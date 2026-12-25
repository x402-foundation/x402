package ledger

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"net/http"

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
	updateID, err := c.interactiveSubmissionExecute(ctx, newExecuteBody(c.cfg.UserID, req))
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

func newExecuteBody(userID string, req canton.ExecuteSubmissionRequest) executeBody {
	return executeBody{
		UserID:               userID,
		PreparedTransaction:  base64.StdEncoding.EncodeToString(req.PreparedTransactionBytes),
		HashingSchemeVersion: req.HashingSchemeVersion,
		PartySignatures: partySignatures{Signatures: []partySignature{{
			Party: req.Payer,
			Signatures: []signature{{
				Format:               "SIGNATURE_FORMAT_CONCAT",
				Signature:            req.SignatureB64,
				SigningAlgorithmSpec: "SIGNING_ALGORITHM_SPEC_ED25519",
				SignedBy:             fingerprint(req.SigningKey),
			}},
		}}},
		SubmissionID: req.SubmissionID,
	}
}

// fingerprint is the id of a public key in Canton: a multihash over a purpose,
// 12 for keys, and the key.
func fingerprint(key ed25519.PublicKey) string {
	sum := sha256.Sum256(append([]byte{0, 0, 0, 12}, key...))
	return "1220" + hex.EncodeToString(sum[:])
}

// LookupSubmission finds the outcome of a submission ExecuteSubmission could
// not read: by its completion, else by its hash among the payer's transactions
// after BeginOffset. That search proves absence only on a participant that
// follows the payer. A failed read is SubmissionUnknown.
func (c *Client) LookupSubmission(ctx context.Context, req canton.LookupSubmissionRequest) canton.SubmissionLookup {
	read := c.readCompletions(ctx, req.Payer, req.BeginOffset)
	found := read.find(req.SubmissionID)
	switch found.kind {
	case completionSettled:
		return canton.SubmissionLookup{Status: canton.SubmissionCommitted, UpdateID: found.updateID}
	case completionRejected:
		return canton.SubmissionLookup{Status: canton.SubmissionRejected}
	case completionMalformed:
		return canton.SubmissionLookup{Status: canton.SubmissionUnknown}
	}
	updateID, err := c.findUpdateID(ctx, req.Payer, req.PreparedTxHash, req.BeginOffset)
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
	if follows, err := c.follows(ctx, req.Payer); err != nil || !follows {
		return canton.SubmissionLookup{Status: canton.SubmissionUnknown}
	}
	return canton.SubmissionLookup{Status: canton.SubmissionAbsent, AbsentUntilMs: read.seenUntilMs}
}
