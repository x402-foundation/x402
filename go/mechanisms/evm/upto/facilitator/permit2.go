package facilitator

import (
	"context"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/extensions/eip2612gassponsor"
	"github.com/x402-foundation/x402/go/v2/extensions/erc20approvalgassponsor"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	exactfacilitator "github.com/x402-foundation/x402/go/v2/mechanisms/evm/exact/facilitator"
	"github.com/x402-foundation/x402/go/v2/types"
)

// VerifyUptoPermit2 verifies an upto Permit2 payment payload against the given requirements.
// simulate controls whether to run an eth_call simulation as part of verification.
func VerifyUptoPermit2(
	ctx context.Context,
	signer evm.FacilitatorEvmSigner,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	permit2Payload *evm.UptoPermit2Payload,
	facilCtx *x402.FacilitatorContext,
	simulate bool,
) (*x402.VerifyResponse, error) {
	return verifyUptoPermit2(ctx, signer, payload, requirements, permit2Payload, facilCtx, simulate, nil)
}

// simulationAmount overrides only the simulated charge, never the signed
// authorization or requirements validation. Nil uses the requirements ceiling.
func verifyUptoPermit2(
	ctx context.Context,
	signer evm.FacilitatorEvmSigner,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	permit2Payload *evm.UptoPermit2Payload,
	facilCtx *x402.FacilitatorContext,
	simulate bool,
	simulationAmount *big.Int,
) (*x402.VerifyResponse, error) {
	payer := permit2Payload.Permit2Authorization.From
	zeroSettlement := simulationAmount != nil && simulationAmount.Sign() == 0

	if payload.Accepted.Scheme != evm.SchemeUpto || requirements.Scheme != evm.SchemeUpto {
		return nil, x402.NewVerifyError(ErrUptoInvalidScheme, payer, "scheme mismatch")
	}

	if payload.Accepted.Network != requirements.Network {
		return nil, x402.NewVerifyError(ErrUptoNetworkMismatch, payer, "network mismatch")
	}

	chainID, err := evm.GetEvmChainId(string(requirements.Network))
	if err != nil {
		return nil, x402.NewVerifyError(ErrUptoFailedToGetNetworkConfig, payer, err.Error())
	}

	tokenAddress := evm.NormalizeAddress(requirements.Asset)

	// Run the asset-contract check concurrently with the signature check below.
	assetCheck := evm.StartAssetContractCheck(ctx, signer, string(requirements.Network), requirements.Asset)

	if !strings.EqualFold(permit2Payload.Permit2Authorization.Spender, evm.X402UptoPermit2ProxyAddress) {
		return nil, x402.NewVerifyError(ErrPermit2InvalidSpender, payer, "invalid spender")
	}

	if !strings.EqualFold(permit2Payload.Permit2Authorization.Witness.To, requirements.PayTo) {
		return nil, x402.NewVerifyError(ErrPermit2RecipientMismatch, payer, "recipient mismatch")
	}

	// Verify the facilitator address in the witness matches one of our signer addresses
	facilitatorAddresses := signer.GetAddresses()
	witnessFacilitator := permit2Payload.Permit2Authorization.Witness.Facilitator
	isFacilitatorMatch := false
	for _, addr := range facilitatorAddresses {
		if strings.EqualFold(addr, witnessFacilitator) {
			isFacilitatorMatch = true
			break
		}
	}
	if !isFacilitatorMatch {
		return nil, x402.NewVerifyError(ErrUptoFacilitatorMismatch, payer, "facilitator mismatch")
	}

	now := time.Now().Unix()
	deadline, ok := new(big.Int).SetString(permit2Payload.Permit2Authorization.Deadline, 10)
	if !ok {
		return nil, x402.NewVerifyError(ErrUptoInvalidPayload, payer, "invalid deadline format")
	}
	if deadline.Cmp(big.NewInt(now+evm.Permit2DeadlineBuffer)) < 0 {
		return nil, x402.NewVerifyError(ErrPermit2DeadlineExpired, payer, "deadline expired")
	}

	validAfter, ok := new(big.Int).SetString(permit2Payload.Permit2Authorization.Witness.ValidAfter, 10)
	if !ok {
		return nil, x402.NewVerifyError(ErrUptoInvalidPayload, payer, "invalid validAfter format")
	}
	if validAfter.Cmp(big.NewInt(now)) > 0 {
		return nil, x402.NewVerifyError(ErrPermit2NotYetValid, payer, "not yet valid")
	}

	authAmount, ok := new(big.Int).SetString(permit2Payload.Permit2Authorization.Permitted.Amount, 10)
	if !ok {
		return nil, x402.NewVerifyError(ErrUptoInvalidPayload, payer, "invalid permitted amount format")
	}
	requiredAmount, ok := new(big.Int).SetString(requirements.Amount, 10)
	if !ok {
		return nil, x402.NewVerifyError(ErrInvalidRequiredAmount, payer, "invalid required amount format")
	}
	if authAmount.Cmp(requiredAmount) != 0 {
		return nil, x402.NewVerifyError(ErrPermit2AmountMismatch, payer, "amount mismatch")
	}

	if !strings.EqualFold(permit2Payload.Permit2Authorization.Permitted.Token, requirements.Asset) {
		return nil, x402.NewVerifyError(ErrPermit2TokenMismatch, payer, "token mismatch")
	}

	signatureBytes, err := evm.HexToBytes(permit2Payload.Signature)
	if err != nil {
		return nil, x402.NewVerifyError(ErrInvalidSignatureFormat, payer, err.Error())
	}

	// One payer code lookup serves the signature check and the deployed-contract fallback below.
	// A lookup that fails is an RPC failure, not an invalid signature; it is reported after the
	// asset check so error precedence is unchanged.
	payerCode, payerCodeErr := signer.GetCode(ctx, payer)
	var (
		sigValid bool
		sigData  *evm.ERC6492SignatureData
		sigErr   error
	)
	if payerCodeErr == nil {
		sigValid, sigData, sigErr = verifyUptoPermit2Signature(ctx, signer, permit2Payload.Permit2Authorization, signatureBytes, chainID, payerCode)
	}

	assetReason, assetErr := assetCheck.Await()
	if assetErr != nil {
		return nil, fmt.Errorf("asset contract check failed: %w", assetErr)
	}
	if assetReason != "" {
		return nil, x402.NewVerifyError(assetReason, payer, fmt.Sprintf("asset %s is not a deployed contract", requirements.Asset))
	}

	if payerCodeErr != nil {
		return nil, x402.NewVerifyError(ErrPermit2FailedToVerifySignature, payer, "payer signature lookup failed")
	}

	if sigErr != nil || !sigValid {
		deployed := false
		if sigData != nil {
			deployed = sigData.CodeDeployed
		} else {
			deployed = len(payerCode) > 0
		}
		// A zero settlement never reaches the chain, so nothing later confirms a
		// deployed wallet signature.
		if !deployed || zeroSettlement {
			return nil, x402.NewVerifyError(ErrPermit2InvalidSignature, payer, "invalid signature")
		}
	}

	if !simulate || zeroSettlement {
		return &x402.VerifyResponse{IsValid: true, Payer: payer}, nil
	}

	if simulationAmount == nil {
		simulationAmount = requiredAmount
	}
	amountRequired := simulationAmount.String()

	// Simulate the actual charge during settlement, or the ceiling during verification.
	// From must equal the facilitator address: the upto proxy enforces
	// msg.sender == witness.facilitator.
	eip2612Info, _ := eip2612gassponsor.ExtractEip2612GasSponsoringInfo(payload.Extensions)
	if eip2612Info != nil {
		if validErr := validateEip2612PermitForPayment(eip2612Info, payer, tokenAddress); validErr != "" {
			return nil, x402.NewVerifyError(validErr, payer, "eip2612 validation failed")
		}

		simOk, simErr := SimulateUptoPermit2SettleWithPermit(ctx, signer, permit2Payload, simulationAmount, eip2612Info.Signature, eip2612Info.Amount, eip2612Info.Deadline)
		if simErr != nil || !simOk {
			resp := DiagnoseUptoPermit2SimulationFailure(ctx, signer, tokenAddress, permit2Payload, amountRequired)
			return nil, x402.NewVerifyError(resp.InvalidReason, payer, "simulation failed")
		}
		return &x402.VerifyResponse{IsValid: true, Payer: payer}, nil
	}

	erc20Info, _ := erc20approvalgassponsor.ExtractInfo(payload.Extensions)
	if erc20Info != nil && facilCtx != nil {
		ext, ok := facilCtx.GetExtension(erc20approvalgassponsor.ERC20ApprovalGasSponsoring.Key()).(*erc20approvalgassponsor.Erc20ApprovalFacilitatorExtension)
		var extensionSigner erc20approvalgassponsor.Erc20ApprovalGasSponsoringSigner
		if ok && ext != nil {
			extensionSigner = ext.ResolveSigner(payload.Accepted.Network)
		}

		if extensionSigner != nil {
			if reason, msg := exactfacilitator.ValidateErc20ApprovalForPayment(erc20Info, payer, tokenAddress); reason != "" {
				return nil, x402.NewVerifyError(reason, payer, msg)
			}

			if simulator, ok := extensionSigner.(erc20approvalgassponsor.Erc20ApprovalGasSponsoringSimulator); ok {
				simArgs, buildErr := BuildUptoPermit2SettleArgs(permit2Payload, simulationAmount)
				if buildErr == nil {
					simOk, simErr := simulator.SimulateTransactions(ctx, []erc20approvalgassponsor.TransactionRequest{
						{Serialized: erc20Info.SignedTransaction},
						{Call: &erc20approvalgassponsor.WriteContractCall{
							Address:  evm.X402UptoPermit2ProxyAddress,
							ABI:      evm.X402UptoPermit2ProxySettleABI,
							Function: evm.FunctionSettle,
							Args:     []interface{}{simArgs.permitStruct(), simArgs.SettlementAmount, simArgs.Owner, simArgs.witnessStruct(), simArgs.Signature},
						}},
					})
					if simErr == nil && simOk {
						return &x402.VerifyResponse{IsValid: true, Payer: payer}, nil
					}
				}
				resp := DiagnoseUptoPermit2SimulationFailure(ctx, signer, tokenAddress, permit2Payload, amountRequired)
				return nil, x402.NewVerifyError(resp.InvalidReason, payer, "simulation failed")
			}

			prereqResp := CheckUptoPermit2Prerequisites(ctx, signer, tokenAddress, payer, amountRequired)
			if !prereqResp.IsValid {
				return nil, x402.NewVerifyError(prereqResp.InvalidReason, payer, "prerequisites check failed")
			}
			return &x402.VerifyResponse{IsValid: true, Payer: payer}, nil
		}
	}

	simOk, simErr := SimulateUptoPermit2Settle(ctx, signer, permit2Payload, simulationAmount)
	if simErr != nil || !simOk {
		resp := DiagnoseUptoPermit2SimulationFailure(ctx, signer, tokenAddress, permit2Payload, amountRequired)
		return nil, x402.NewVerifyError(resp.InvalidReason, payer, "simulation failed")
	}

	return &x402.VerifyResponse{IsValid: true, Payer: payer}, nil
}

// SettleUptoPermit2 settles an upto Permit2 payment by calling x402UptoPermit2Proxy.settle().
// simulateInSettle controls whether to run an eth_call simulation as part of pre-settle verification.
// store is consulted first (keyed on permit2Payload.Signature) to reconcile a
// previously-broadcast-but-unconfirmed transaction from a prior settlement_pending
// response, instead of re-broadcasting. A nil store disables this fast path.
func SettleUptoPermit2(
	ctx context.Context,
	signer evm.FacilitatorEvmSigner,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	permit2Payload *evm.UptoPermit2Payload,
	facilCtx *x402.FacilitatorContext,
	simulateInSettle bool,
	store x402.PendingSettlementStore,
) (*x402.SettleResponse, error) {
	network := x402.Network(payload.Accepted.Network)
	payer := permit2Payload.Permit2Authorization.From

	// Parsed up front: requirements.Amount is identical on a resource-server
	// retry (byte-identical payload/requirements), so the fast path below can
	// safely reuse it to report the settled Amount without re-verifying.
	settlementAmount, ok := new(big.Int).SetString(requirements.Amount, 10)
	if !ok || settlementAmount.Sign() < 0 {
		return nil, x402.NewSettleError(ErrUptoInvalidPayload, payer, network, "", "invalid settlement amount")
	}

	if store != nil && permit2Payload.Signature != "" {
		if txHash, ok, _ := store.Get(ctx, permit2Payload.Signature); ok {
			// Remove before reconciling (rather than after) so a concurrent retry
			// of the same payload misses here instead of also reconciling: it
			// falls through to the normal broadcast path, which independently
			// rejects it as an on-chain replay (nonce already consumed).
			_ = store.Delete(ctx, permit2Payload.Signature)
			receiptWaitSigner := exactfacilitator.ResolvePermit2ReceiptWaitSigner(signer, facilCtx, payload.Extensions, payload.Accepted.Network)
			return exactfacilitator.AwaitPermit2Settlement(
				ctx, store, receiptWaitSigner, permit2Payload.Signature, txHash, payer, network, ErrUptoTransactionFailed, settlementAmount.String(),
			)
		}
	}

	// Reject charges above the signed ceiling before simulation or broadcast.
	permittedAmount, ok := new(big.Int).SetString(permit2Payload.Permit2Authorization.Permitted.Amount, 10)
	if !ok {
		return nil, x402.NewSettleError(ErrUptoInvalidPayload, payer, network, "", "invalid permitted amount")
	}
	if settlementAmount.Cmp(permittedAmount) > 0 {
		return nil, x402.NewSettleError(ErrUptoSettlementExceedsAmount, payer, network, "", "settlement exceeds permitted amount")
	}

	// Re-verify against the signed ceiling, but simulate only the actual charge.
	// Zero settlements still require verification without a transfer simulation.
	verifyRequirements := requirements
	verifyRequirements.Amount = permit2Payload.Permit2Authorization.Permitted.Amount

	verifyResp, err := verifyUptoPermit2(ctx, signer, payload, verifyRequirements, permit2Payload, facilCtx, simulateInSettle, settlementAmount)
	if err != nil {
		ve := &x402.VerifyError{}
		if errors.As(err, &ve) {
			return nil, x402.NewSettleError(ve.InvalidReason, ve.Payer, network, "", ve.InvalidMessage)
		}
		return nil, x402.NewSettleError(ErrUptoVerificationFailed, payer, network, "", err.Error())
	}

	// Zero settlement — no on-chain tx needed
	if settlementAmount.Sign() == 0 {
		return &x402.SettleResponse{
			Success:     true,
			Transaction: "",
			Network:     network,
			Payer:       verifyResp.Payer,
			Amount:      "0",
		}, nil
	}

	args, buildErr := BuildUptoPermit2SettleArgs(permit2Payload, settlementAmount)
	if buildErr != nil {
		return nil, x402.NewSettleError(ErrUptoInvalidPayload, payer, network, "", buildErr.Error())
	}

	permitStruct := args.permitStruct()
	witnessStruct := args.witnessStruct()

	dataSuffix, err := evm.ResolveDataSuffix(facilCtx, evm.DataSuffixContext{Payload: payload, Requirements: requirements})
	if err != nil {
		return nil, x402.NewSettleError(ErrUptoInvalidPayload, payer, network, "", err.Error())
	}

	eip2612Info, _ := eip2612gassponsor.ExtractEip2612GasSponsoringInfo(payload.Extensions)
	erc20Info, _ := erc20approvalgassponsor.ExtractInfo(payload.Extensions)

	var txHash string

	switch {
	case eip2612Info != nil:
		v, r, s, splitErr := splitEip2612Signature(eip2612Info.Signature)
		if splitErr != nil {
			return nil, x402.NewSettleError(ErrUptoInvalidPayload, payer, network, "", "invalid eip2612 signature format")
		}

		eip2612Value, ok := new(big.Int).SetString(eip2612Info.Amount, 10)
		if !ok {
			return nil, x402.NewSettleError(ErrUptoInvalidPayload, payer, network, "", "invalid eip2612 amount")
		}
		eip2612Deadline, ok := new(big.Int).SetString(eip2612Info.Deadline, 10)
		if !ok {
			return nil, x402.NewSettleError(ErrUptoInvalidPayload, payer, network, "", "invalid eip2612 deadline")
		}

		permit2612Struct := EIP2612PermitData{
			Value:    eip2612Value,
			Deadline: eip2612Deadline,
			R:        r,
			S:        s,
			V:        v,
		}

		txHash, err = signer.WriteContract(
			ctx,
			evm.X402UptoPermit2ProxyAddress,
			evm.X402UptoPermit2ProxySettleWithPermitABI,
			evm.FunctionSettleWithPermit,
			dataSuffix,
			permit2612Struct,
			permitStruct,
			args.SettlementAmount,
			args.Owner,
			witnessStruct,
			args.Signature,
		)

	case erc20Info != nil && facilCtx != nil:
		ext, ok := facilCtx.GetExtension(erc20approvalgassponsor.ERC20ApprovalGasSponsoring.Key()).(*erc20approvalgassponsor.Erc20ApprovalFacilitatorExtension)
		var extensionSigner erc20approvalgassponsor.Erc20ApprovalGasSponsoringSigner
		if ok && ext != nil {
			extensionSigner = ext.ResolveSigner(payload.Accepted.Network)
		}
		if extensionSigner != nil {
			settle := erc20approvalgassponsor.WriteContractCall{
				Address:    evm.X402UptoPermit2ProxyAddress,
				ABI:        evm.X402UptoPermit2ProxySettleABI,
				Function:   evm.FunctionSettle,
				Args:       []interface{}{permitStruct, args.SettlementAmount, args.Owner, witnessStruct, args.Signature},
				DataSuffix: dataSuffix,
			}
			txHashes, sendErr := extensionSigner.SendTransactions(ctx, []erc20approvalgassponsor.TransactionRequest{
				{Serialized: erc20Info.SignedTransaction},
				{Call: &settle},
			})
			if sendErr != nil {
				err = sendErr
			} else if finalHash, hashOk := evm.FinalHashFromTwoRequestSend(txHashes); !hashOk || !evm.IsValidTxHash(finalHash) {
				err = fmt.Errorf("%s: extension signer returned no valid settlement transaction hash", ErrErc20ApprovalTxFailed)
			} else {
				txHash = finalHash
			}
		} else {
			txHash, err = signer.WriteContract(
				ctx,
				evm.X402UptoPermit2ProxyAddress,
				evm.X402UptoPermit2ProxySettleABI,
				evm.FunctionSettle,
				dataSuffix,
				permitStruct,
				args.SettlementAmount,
				args.Owner,
				witnessStruct,
				args.Signature,
			)
		}

	default:
		txHash, err = signer.WriteContract(
			ctx,
			evm.X402UptoPermit2ProxyAddress,
			evm.X402UptoPermit2ProxySettleABI,
			evm.FunctionSettle,
			dataSuffix,
			permitStruct,
			args.SettlementAmount,
			args.Owner,
			witnessStruct,
			args.Signature,
		)
	}

	if err != nil {
		errorReason := parseUptoPermit2Error(err)
		return nil, x402.NewSettleError(errorReason, payer, network, "", err.Error())
	}

	receiptWaitSigner := exactfacilitator.ResolvePermit2ReceiptWaitSigner(signer, facilCtx, payload.Extensions, payload.Accepted.Network)
	return exactfacilitator.AwaitPermit2Settlement(
		ctx, store, receiptWaitSigner, permit2Payload.Signature, txHash, verifyResp.Payer, network, ErrUptoTransactionFailed, settlementAmount.String(),
	)
}

// verifyUptoPermit2Signature verifies the upto Permit2 EIP-712 signature.
func verifyUptoPermit2Signature(
	ctx context.Context,
	signer evm.FacilitatorEvmSigner,
	authorization evm.UptoPermit2Authorization,
	signature []byte,
	chainID *big.Int,
	payerCode []byte,
) (bool, *evm.ERC6492SignatureData, error) {
	hash, err := evm.HashUptoPermit2Authorization(authorization, chainID)
	if err != nil {
		return false, nil, err
	}

	var hash32 [32]byte
	copy(hash32[:], hash)

	return evm.VerifyUniversalSignatureWithCode(ctx, signer, authorization.From, hash32, signature, true, payerCode)
}

var validateEip2612PermitForPayment = evm.ValidateEip2612PermitForPayment

func parseUptoPermit2Error(err error) string {
	msg := err.Error()
	switch {
	case strings.Contains(msg, "Permit2612AmountMismatch"):
		return ErrPermit2612AmountMismatch
	case strings.Contains(msg, "InvalidAmount"):
		return ErrPermit2InvalidAmount
	case strings.Contains(msg, "InvalidDestination"):
		return ErrPermit2InvalidDestination
	case strings.Contains(msg, "InvalidOwner"):
		return ErrPermit2InvalidOwner
	case strings.Contains(msg, "PaymentTooEarly"):
		return ErrPermit2PaymentTooEarly
	case strings.Contains(msg, "InvalidSignature"), strings.Contains(msg, "SignatureExpired"):
		return ErrPermit2InvalidSignature
	case strings.Contains(msg, "InvalidNonce"):
		return ErrPermit2InvalidNonce
	case strings.Contains(msg, "erc20_approval_tx_failed"):
		return ErrErc20ApprovalBroadcastFailed
	case strings.Contains(msg, "AmountExceedsPermitted"):
		return ErrUptoAmountExceedsPermitted
	case strings.Contains(msg, "UnauthorizedFacilitator"):
		return ErrUptoUnauthorizedFacilitator
	default:
		return ErrUptoTransactionFailed
	}
}
