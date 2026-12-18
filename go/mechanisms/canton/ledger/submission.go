package ledger

import (
	"context"
	"encoding/base64"
	"net/http"
	"strings"

	"github.com/x402-foundation/x402/go/v2/mechanisms/canton"
)

// ExecuteSubmission relays a payer-signed prepared transaction and returns its
// committed updateId. A definite refusal or rejection is returned as *Error; a
// submission that may have been accepted is *canton.SubmissionOutcomeUnknownError,
// carrying the ledger end read before submitting.
func (c *Client) ExecuteSubmission(ctx context.Context, req canton.ExecuteSubmissionRequest) (canton.ExecuteResult, error) {
	offset0, err := c.getLedgerEnd(ctx)
	if err != nil {
		return canton.ExecuteResult{}, err
	}
	updateID, err := c.interactiveSubmissionExecute(ctx, newExecuteBody(req))
	if err != nil {
		// Only a definite refusal proves nothing was submitted; a timeout, a
		// dropped connection, an unreadable body or a 5xx may have reached the ledger.
		if isDefiniteExecuteRefusal(err) {
			return canton.ExecuteResult{}, err
		}
		status, _ := httpStatus(err)
		return canton.ExecuteResult{}, &canton.SubmissionOutcomeUnknownError{Cause: err, BeginOffset: offset0, Duplicate: status == http.StatusConflict}
	}
	if updateID != "" {
		return canton.ExecuteResult{UpdateID: updateID}, nil
	}
	updateID, err = c.pollCompletionUpdateID(ctx, req.Payer, req.SubmissionID, offset0)
	if err != nil {
		// A rejecting completion proves nothing moved; any other failure is unknown.
		code := errorCode(err)
		if code == CodeSubmissionFailed {
			return canton.ExecuteResult{}, err
		}
		return canton.ExecuteResult{}, &canton.SubmissionOutcomeUnknownError{Cause: err, BeginOffset: offset0, Duplicate: code == CodeDuplicateSubmission}
	}
	return canton.ExecuteResult{UpdateID: updateID}, nil
}

// newExecuteBody signs for the payer with its namespace fingerprint (the part
// after "::"), which for a single-key external party is its signing key's.
func newExecuteBody(req canton.ExecuteSubmissionRequest) executeBody {
	signedBy := ""
	if parts := strings.Split(req.Payer, "::"); len(parts) > 1 {
		signedBy = parts[1]
	}
	return executeBody{
		PreparedTransaction:  base64.StdEncoding.EncodeToString(req.PreparedTransactionBytes),
		HashingSchemeVersion: req.HashingSchemeVersion,
		PartySignatures: partySignatures{Signatures: []partySignature{{
			Party: req.Payer,
			Signatures: []signature{{
				Format:               "SIGNATURE_FORMAT_CONCAT",
				Signature:            req.SignatureB64,
				SigningAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
				SignedBy:             signedBy,
			}},
		}}},
		SubmissionID: req.SubmissionID,
	}
}

// LookupSubmission finds the outcome of a submission ExecuteSubmission could
// not read: by its completion, else by its command id among the payer's
// transactions after BeginOffset. That search proves absence only on a
// participant hosting the payer. A failed read is SubmissionUnknown.
func (c *Client) LookupSubmission(ctx context.Context, req canton.LookupSubmissionRequest) canton.SubmissionLookup {
	found := c.findCompletion(ctx, req.Payer, req.SubmissionID, req.BeginOffset)
	switch found.kind {
	case completionSettled:
		return canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: found.updateID}
	case completionRejected:
		return canton.SubmissionLookup{Status: canton.SubmissionRejected}
	case completionMalformed:
		return canton.SubmissionLookup{Status: canton.SubmissionUnknown}
	}
	updateID, err := c.findCommandUpdateID(ctx, req.Payer, req.CommandID, req.BeginOffset)
	if err != nil {
		return canton.SubmissionLookup{Status: canton.SubmissionUnknown}
	}
	if updateID != "" {
		return canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: updateID}
	}
	// An earlier relay was accepted; it may have committed before the searched range.
	if found.kind == completionDuplicate {
		return canton.SubmissionLookup{Status: canton.SubmissionUnknown}
	}
	local, err := c.isPartyLocal(ctx, req.Payer)
	if err != nil || !local {
		return canton.SubmissionLookup{Status: canton.SubmissionUnknown}
	}
	return canton.SubmissionLookup{Status: canton.SubmissionAbsent}
}
