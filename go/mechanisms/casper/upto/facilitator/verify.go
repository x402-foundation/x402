package facilitator

import (
	"context"
	"encoding/hex"
	"errors"
	"fmt"
	"math/big"
	"net/http"
	"regexp"
	"strings"
	"time"

	casperSDK "github.com/make-software/casper-go-sdk/v2/casper"
	casperrpc "github.com/make-software/casper-go-sdk/v2/rpc"
	caspertypes "github.com/make-software/casper-go-sdk/v2/types"
	"github.com/make-software/casper-go-sdk/v2/types/key"
	"github.com/make-software/casper-go-sdk/v2/types/keypair"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/casper"
	"github.com/x402-foundation/x402/go/v2/types"
)

// verifyPhase selects the Phase 3 amount rule: at verify requirements.Amount
// is the signed maximum; at settle it is the amount to charge.
type verifyPhase int

const (
	phaseVerify verifyPhase = iota
	phaseSettle
)

// minSettleWindowSeconds is the least time a deadline must leave to settle,
// matching Casper's block time.
const minSettleWindowSeconds = 8

// simulationTTL is the TTL of the signed speculative-execution deploy.
const simulationTTL = 16 * time.Second

// verified is a payload that passed every Phase 3 check, with each field
// parsed once so settlement never re-parses it.
type verified struct {
	payload       *casper.UptoCasperPayload
	payer         string
	network       string
	networkConfig casper.NetworkConfig
	contracts     casper.UptoContracts

	// transferAmount is permitted.amount at verify and requirements.Amount at settle.
	transferAmount  *big.Int
	permittedAmount *big.Int
	nonce           *big.Int
	deadline        uint64
	validAfter      uint64

	from        [33]byte
	token       [33]byte
	to          [33]byte
	facilitator [33]byte
	signature   [65]byte
	publicKey   keypair.PublicKey
}

var wireAddressRegex = regexp.MustCompile(`^(00|01)[0-9a-f]{64}$`)

// decodeAddress decodes a 66-char lowercase tagged address.
func decodeAddress(s string) ([33]byte, error) {
	var out [33]byte
	if !wireAddressRegex.MatchString(s) {
		return out, fmt.Errorf("%q is not a 33-byte lowercase hex address tagged 00 or 01", s)
	}
	b, _ := hex.DecodeString(s)
	copy(out[:], b)
	return out, nil
}

// verify runs Phase 3 in spec order. At phaseSettle step 4 is replaced by
// requirements.Amount <= permitted.amount, and steps 8–10 use requirements.Amount.
// A zero settlement stops after step 4: no funds move and nothing is submitted,
// so steps 5–10 do not apply and the chain is not read.
func (f *UptoCasperScheme) verify(
	ctx context.Context,
	payload types.PaymentPayload,
	requirements types.PaymentRequirements,
	phase verifyPhase,
) (*verified, error) {
	// 1. Scheme, network, payload parsing.
	if payload.Accepted.Scheme != casper.SchemeUpto {
		return nil, x402.NewVerifyError(ErrUnsupportedScheme, "", fmt.Sprintf("unsupported scheme: %s", payload.Accepted.Scheme))
	}
	if payload.Accepted.Network != requirements.Network {
		return nil, x402.NewVerifyError(ErrInvalidNetwork, "", fmt.Sprintf("network mismatch: payload=%s requirements=%s", payload.Accepted.Network, requirements.Network))
	}
	network := requirements.Network
	contracts, err := casper.GetUptoContracts(network)
	if err != nil {
		return nil, x402.NewVerifyError(ErrInvalidNetwork, "", err.Error())
	}
	networkCfg, err := f.signer.GetNetworkConfig(ctx, network)
	if err != nil {
		return nil, x402.NewVerifyError(ErrInvalidNetwork, "", err.Error())
	}

	p, err := casper.UptoPayloadFromMap(payload.Payload)
	if err != nil {
		return nil, x402.NewVerifyError(ErrInvalidPayload, "", err.Error())
	}
	auth := p.Permit2Authorization
	payer := auth.From
	v, err := parseAuthorization(p)
	if err != nil {
		return nil, x402.NewVerifyError(ErrInvalidPayload, payer, err.Error())
	}
	v.payload, v.payer, v.network, v.networkConfig, v.contracts = p, payer, network, networkCfg, contracts

	// 2. Bindings. Payload addresses are lowercase; requirements may not be.
	if auth.Permitted.Token != "01"+strings.ToLower(requirements.Asset) {
		return nil, x402.NewVerifyError(ErrPermit2TokenMismatch, payer, fmt.Sprintf("permitted.token=%s asset=%s", auth.Permitted.Token, requirements.Asset))
	}
	if auth.Witness.To != strings.ToLower(requirements.PayTo) {
		return nil, x402.NewVerifyError(ErrPermit2RecipientMismatch, payer, fmt.Sprintf("witness.to=%s payTo=%s", auth.Witness.To, requirements.PayTo))
	}
	extraFacilitator, _ := requirements.Extra["facilitatorAddress"].(string)
	if auth.Witness.Facilitator != strings.ToLower(extraFacilitator) {
		return nil, x402.NewVerifyError(ErrFacilitatorMismatch, payer, fmt.Sprintf("witness.facilitator=%s extra.facilitatorAddress=%s", auth.Witness.Facilitator, extraFacilitator))
	}
	if !f.controls(ctx, network, auth.Witness.Facilitator) {
		return nil, x402.NewVerifyError(ErrFacilitatorMismatch, payer, fmt.Sprintf("witness.facilitator=%s is not an account of this facilitator", auth.Witness.Facilitator))
	}
	if auth.Spender != "01"+strings.ToLower(contracts.ProxyPackage) {
		return nil, x402.NewVerifyError(ErrPermit2InvalidSpender, payer, fmt.Sprintf("spender=%s is not the canonical proxy", auth.Spender))
	}
	if auth.From == strings.ToLower(requirements.PayTo) {
		return nil, x402.NewVerifyError(ErrSelfPayment, payer, "from equals payTo")
	}

	// 3. Signature.
	if err := f.verifySignature(p, v); err != nil {
		return nil, x402.NewVerifyError(ErrPermit2InvalidSignature, payer, err.Error())
	}

	// 4. Amount.
	requiredAmount, err := casper.ParseCanonicalU256(requirements.Amount)
	switch {
	case phase == phaseVerify && (err != nil || requiredAmount.Cmp(v.permittedAmount) != 0):
		return nil, x402.NewVerifyError(ErrPermit2AmountMismatch, payer, fmt.Sprintf("permitted.amount=%s requirements.amount=%s", auth.Permitted.Amount, requirements.Amount))
	case phase == phaseSettle && err != nil:
		return nil, x402.NewVerifyError(ErrInvalidPayload, payer, fmt.Sprintf("invalid requirements.amount: %v", err))
	case phase == phaseSettle && requiredAmount.Cmp(v.permittedAmount) > 0:
		return nil, x402.NewVerifyError(ErrSettlementExceedsAmount, payer, fmt.Sprintf("requirements.amount=%s exceeds permitted.amount=%s", requirements.Amount, auth.Permitted.Amount))
	}
	v.transferAmount = requiredAmount

	// Zero settlement: no funds move and nothing is submitted, so steps 5–10 do not apply.
	if phase == phaseSettle && v.transferAmount.Sign() == 0 {
		return v, nil
	}

	// 5–9. Chain state, read at one state root.
	view, err := f.chainReader(ctx, networkCfg.RPCURL, contracts, strings.ToLower(requirements.Asset), v.from, v.nonce)
	if err != nil {
		return nil, x402.NewVerifyError(ErrPreflightFailed, payer, err.Error())
	}
	if err := f.checkChainView(view, v, requirements.MaxTimeoutSeconds); err != nil {
		return nil, err
	}

	// 10. Simulate the exact settle call. The spec says SHOULD whenever a node
	// serving speculative_exec is available, so it runs when one is configured.
	if v.transferAmount.Sign() > 0 {
		if url := f.signer.GetSpeculativeRpcUrl(network); url != "" {
			if err := f.simulateSettle(ctx, v, url); err != nil {
				return nil, err
			}
		}
	}
	return v, nil
}

// parseAuthorization decodes every address and number of the payload; any
// failure is invalid_payload.
func parseAuthorization(p *casper.UptoCasperPayload) (*verified, error) {
	a := p.Permit2Authorization
	v := &verified{}
	var err error
	for _, field := range []struct {
		name  string
		value string
		out   *[33]byte
	}{
		{"from", a.From, &v.from},
		{"permitted.token", a.Permitted.Token, &v.token},
		{"spender", a.Spender, nil},
		{"witness.to", a.Witness.To, &v.to},
		{"witness.facilitator", a.Witness.Facilitator, &v.facilitator},
	} {
		decoded, err := decodeAddress(field.value)
		if err != nil {
			return nil, fmt.Errorf("invalid %s: %w", field.name, err)
		}
		if field.out != nil {
			*field.out = decoded
		}
	}
	if v.from[0] != key.TypeIDAccount {
		return nil, fmt.Errorf("invalid from: must be an account address (tag 00)")
	}
	if v.permittedAmount, err = casper.ParseCanonicalU256(a.Permitted.Amount); err != nil {
		return nil, fmt.Errorf("invalid permitted.amount: %w", err)
	}
	if v.nonce, err = casper.ParseCanonicalU256(a.Nonce); err != nil {
		return nil, fmt.Errorf("invalid nonce: %w", err)
	}
	if v.deadline, err = casper.ParseCanonicalU64(a.Deadline); err != nil {
		return nil, fmt.Errorf("invalid deadline: %w", err)
	}
	if v.validAfter, err = casper.ParseCanonicalU64(a.Witness.ValidAfter); err != nil {
		return nil, fmt.Errorf("invalid witness.validAfter: %w", err)
	}
	return v, nil
}

// controls reports whether address is one of the accounts this facilitator signs with.
func (f *UptoCasperScheme) controls(ctx context.Context, network, address string) bool {
	for _, own := range f.facilitatorAddresses(ctx, network) {
		if own == address {
			return true
		}
	}
	return false
}

// verifySignature checks Phase 3 step 3 and records the decoded public key and
// signature on v.
func (f *UptoCasperScheme) verifySignature(p *casper.UptoCasperPayload, v *verified) error {
	publicKey, err := keypair.NewPublicKey(p.PublicKey)
	if err != nil || len(p.PublicKey) != publicKey.SerializedLength()*2 {
		return fmt.Errorf("invalid public key")
	}
	sigBytes, err := hex.DecodeString(p.Signature)
	if err != nil || len(sigBytes) != 65 {
		return fmt.Errorf("signature must be 65 bytes hex")
	}
	var sig [65]byte
	copy(sig[:], sigBytes)
	if sig[0] != publicKey.Bytes()[0] {
		return fmt.Errorf("signature and public key algorithm tags must match")
	}
	if err := casper.ValidateSignatureFormat(sig); err != nil {
		return err
	}
	if v.payer != "00"+publicKey.AccountHash().ToHex() {
		return fmt.Errorf("from is not the account of publicKey")
	}
	permit2, err := casper.DecodeContractPackageHash(v.contracts.Permit2Package)
	if err != nil {
		return err
	}
	digest, err := casper.UptoPermit2Digest(v.network, permit2, p.Permit2Authorization)
	if err != nil {
		return err
	}
	ok, err := f.signer.VerifyEIP712Signature(digest, sig, p.PublicKey)
	if err != nil {
		return err
	}
	if !ok {
		return fmt.Errorf("signature verification failed")
	}
	v.signature, v.publicKey = sig, publicKey
	return nil
}

// checkChainView applies Phase 3 steps 5–9 against chain time and state.
func (f *UptoCasperScheme) checkChainView(view chainView, v *verified, maxTimeoutSeconds int) error {
	now := view.ChainTime
	if now < v.validAfter {
		return x402.NewVerifyError(ErrPermit2NotYetValid, v.payer, fmt.Sprintf("chain time %d is before validAfter %d", now, v.validAfter))
	}
	if now > v.deadline {
		return x402.NewVerifyError(ErrPermit2DeadlineExpired, v.payer, fmt.Sprintf("chain time %d is after deadline %d", now, v.deadline))
	}
	if v.deadline-now < minSettleWindowSeconds {
		return x402.NewVerifyError(ErrInvalidDeadline, v.payer, fmt.Sprintf("deadline %d leaves under %d seconds to settle at chain time %d", v.deadline, minSettleWindowSeconds, now))
	}
	var maxTimeout uint64
	if maxTimeoutSeconds > 0 {
		maxTimeout = uint64(maxTimeoutSeconds)
	}
	// deadline - now cannot underflow here; compare that way so the bound
	// cannot overflow for large maxTimeoutSeconds.
	if v.deadline-now > maxTimeout && v.deadline-now-maxTimeout > f.config.DeadlineSkewSeconds {
		return x402.NewVerifyError(ErrInvalidDeadline, v.payer, fmt.Sprintf("deadline %d is later than chain time %d + maxTimeoutSeconds %d + skew %d", v.deadline, now, maxTimeout, f.config.DeadlineSkewSeconds))
	}
	if view.NonceUsed {
		return x402.NewVerifyError(ErrPermit2InvalidNonce, v.payer, "Permit2 nonce is already used")
	}
	// Zero settlements return before the chain is read, so this only applies to a
	// verify of an authorization with permitted.amount 0: it has nothing to pause,
	// approve or fund.
	if v.transferAmount.Sign() == 0 {
		return nil
	}
	if view.Paused {
		return x402.NewVerifyError(ErrPermit2Paused, v.payer, "Permit2 is paused")
	}
	if view.Allowance == nil || view.Allowance.Cmp(v.transferAmount) < 0 {
		return x402.NewVerifyError(ErrPermit2AllowanceRequired, v.payer, fmt.Sprintf("Permit2 allowance %v is below %s", view.Allowance, v.transferAmount))
	}
	if view.Balance == nil || view.Balance.Cmp(v.transferAmount) < 0 {
		return x402.NewVerifyError(ErrInsufficientFunds, v.payer, fmt.Sprintf("balance %v is below %s", view.Balance, v.transferAmount))
	}
	return nil
}

func (f *UptoCasperScheme) paymentMotes() uint64 {
	if f.config.LimitedPaymentMotes != nil {
		return *f.config.LimitedPaymentMotes
	}
	return defaultUptoPaymentMotes
}

// simulateSettle speculatively executes the proxy settle call for
// v.transferAmount from the facilitator account. The deploy is never broadcast.
func (f *UptoCasperScheme) simulateSettle(ctx context.Context, v *verified, speculativeRpcURL string) error {
	fail := func(err error) error {
		return x402.NewVerifyError(ErrPermit2SimulationFailed, v.payer, err.Error())
	}
	deploy, err := f.buildSettleDeploy(ctx, v)
	if errors.Is(err, errSettlingAccountMismatch) {
		return x402.NewVerifyError(ErrFacilitatorMismatch, v.payer, err.Error())
	}
	if err != nil {
		return fail(err)
	}
	if err := f.signer.SignDeploy(deploy, v.network); err != nil {
		return fail(err)
	}
	client := casperrpc.NewSpeculativeClient(casperSDK.NewRPCHandler(speculativeRpcURL, http.DefaultClient))
	result, err := client.SpeculativeExec(ctx, *deploy, nil)
	if err != nil {
		return fail(err)
	}
	if msg := result.ExecutionResult.ErrorMessage; msg != nil {
		// Only listed reverts carry their own reason; any other simulation
		// failure is permit2_simulation_failed (spec Phase 3 step 10).
		reason, listed := revertReason(*msg)
		if !listed {
			reason = ErrPermit2SimulationFailed
		}
		return x402.NewVerifyError(reason, v.payer, "speculative execution failed: "+*msg)
	}
	if len(result.ExecutionResult.Effects) == 0 {
		return fail(fmt.Errorf("speculative execution returned no effects, so the settlement cannot be confirmed"))
	}
	return nil
}

// buildSettleDeploy builds an unsigned deploy from the facilitator account
// that calls the proxy package's settle entry point.
func (f *UptoCasperScheme) buildSettleDeploy(ctx context.Context, v *verified) (*caspertypes.Deploy, error) {
	publicKey, err := f.settlingPublicKey(ctx, v)
	if err != nil {
		return nil, err
	}
	args, err := buildSettleArgs(v, v.transferAmount)
	if err != nil {
		return nil, err
	}
	proxy, err := casperSDK.NewHash(v.contracts.ProxyPackage)
	if err != nil {
		return nil, fmt.Errorf("invalid proxy package hash: %w", err)
	}

	header := caspertypes.DefaultDeployHeader()
	// The simulation deploy is fully signed and settles the full permitted
	// amount at /verify; keep it short-lived in case it is ever rebroadcast.
	header.TTL = caspertypes.Duration(simulationTTL)
	header.Account = publicKey
	header.ChainName = casper.ChainNameFromNetwork(v.networkConfig.ChainName)
	header.GasPrice = 1

	payment := caspertypes.StandardPayment(new(big.Int).SetUint64(f.paymentMotes()))
	session := caspertypes.ExecutableDeployItem{
		StoredVersionedContractByHash: &caspertypes.StoredVersionedContractByHash{
			Hash:       key.ContractHash{Hash: proxy},
			EntryPoint: "settle",
			Args:       &args,
		},
	}
	return caspertypes.MakeDeploy(header, payment, session)
}
