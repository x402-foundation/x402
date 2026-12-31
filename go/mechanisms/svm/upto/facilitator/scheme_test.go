package facilitator

import (
	"context"
	"errors"
	"strconv"
	"testing"
	"time"

	solana "github.com/gagliardetto/solana-go"
	"github.com/gagliardetto/solana-go/rpc"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/paymentchannels/generated"
	"github.com/x402-foundation/x402/go/v2/mechanisms/svm/upto"
	"github.com/x402-foundation/x402/go/v2/types"
)

// newScheme wires a facilitator against the stub RPC.
func newScheme(signer *mockSigner, stub *stubRPC, config *Config) *UptoSvmScheme {
	signer.attachRPC(rpc.New(stub.url))
	return NewUptoSvmScheme(signer, config)
}

// settleErrorReason extracts the scheme error code from a settle failure.
func settleErrorReason(t *testing.T, err error) string {
	t.Helper()
	settleErr := &x402.SettleError{}
	require.ErrorAs(t, err, &settleErr)
	return settleErr.ErrorReason
}

// verifyErrorReason extracts the scheme error code from a verify failure.
func verifyErrorReason(t *testing.T, err error) string {
	t.Helper()
	verifyErr := &x402.VerifyError{}
	require.ErrorAs(t, err, &verifyErr)
	return verifyErr.InvalidReason
}

func TestSchemeIdentity(t *testing.T) {
	scheme := newScheme(newMockSigner(t, 1), newStubRPC(t), nil)

	assert.Equal(t, "upto", scheme.Scheme())
	assert.Equal(t, "solana:*", scheme.CaipFamily())
}

func TestGetExtraAdvertisesAManagedFeePayer(t *testing.T) {
	signer := newMockSigner(t, 3)
	scheme := newScheme(signer, newStubRPC(t), nil)
	managed := map[string]bool{}
	for _, address := range signer.GetAddresses(context.Background(), testNetwork) {
		managed[address.String()] = true
	}

	selected := map[string]bool{}
	for i := 0; i < 50; i++ {
		extra := scheme.GetExtra(testNetwork)
		feePayer, ok := extra[upto.ExtraFeePayer].(string)
		require.True(t, ok)
		require.True(t, managed[feePayer], "the advertised feePayer must be one this facilitator signs for")
		selected[feePayer] = true
	}
	assert.Greater(t, len(selected), 1, "selection spreads load across the signer pool")

	assert.ElementsMatch(t, []string{
		signer.keys[0].PublicKey().String(),
		signer.keys[1].PublicKey().String(),
		signer.keys[2].PublicKey().String(),
	}, scheme.GetSigners(testNetwork))
}

func TestVerifyAcceptsAWellFormedOpen(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	response, err := scheme.Verify(context.Background(), fixture.payload, fixture.requirements, nil)
	require.NoError(t, err)

	assert.True(t, response.IsValid)
	assert.Equal(t, fixture.payerKey.PublicKey().String(), response.Payer)
	assert.Empty(t, signer.sentTransactions(), "verify is read-only and never broadcasts")
	assert.Zero(t, stub.simulations(), "verify does not simulate")
}

// Phase 3 step 4: the read-only verify refuses an open whose channel already
// exists, as the deposit settle does.
func TestVerifyRejectsAChannelThatAlreadyExists(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	_, err := scheme.Verify(context.Background(), fixture.payload, fixture.requirements, nil)
	assert.Equal(t, ErrChannelAlreadyOpen, verifyErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions(), "verify is read-only and never broadcasts")
}

// The scheme types openSlot as a JSON number; the decimal string clients emit
// and the number both verify.
func TestVerifyAcceptsANumericOpenSlot(t *testing.T) {
	signer := newMockSigner(t, 1)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, newStubRPC(t), nil)
	slot, err := strconv.ParseUint(fixture.payload.Payload["openSlot"].(string), 10, 64)
	require.NoError(t, err)

	payload := fixture.withPayload(map[string]interface{}{"openSlot": float64(slot)})
	response, err := scheme.Verify(context.Background(), payload, fixture.requirements, nil)
	require.NoError(t, err)
	assert.True(t, response.IsValid)
}

func TestVerifyRejections(t *testing.T) {
	tests := []struct {
		name       string
		payload    func(t *testing.T, f *paymentFixture) types.PaymentPayload
		require    func(t *testing.T, f *paymentFixture) types.PaymentRequirements
		wantReason string
	}{
		{
			name: "payload from another mechanism",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				payload := f.payload
				payload.Payload = map[string]interface{}{"transaction": "AQ=="}
				return payload
			},
			wantReason: ErrUnsupportedPayloadType,
		},
		{
			name: "scheme mismatch",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				payload := f.payload
				payload.Accepted.Scheme = "exact"
				return payload
			},
			wantReason: ErrUnsupportedScheme,
		},
		{
			name: "network mismatch",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				payload := f.payload
				payload.Accepted.Network = "solana"
				return payload
			},
			wantReason: ErrNetworkMismatch,
		},
		{
			name: "client-supplied voucher",
			payload: func(t *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.claimPayload(t, 1)
			},
			wantReason: ErrUnexpectedVoucher,
		},
		{
			name: "client-supplied empty voucher key",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{svm.UptoVoucherSignatureField: ""})
			},
			wantReason: ErrUnexpectedVoucher,
		},
		{
			name: "client-supplied type",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{svm.UptoPayloadTypeField: svm.UptoPayloadTypeDeposit})
			},
			wantReason: ErrPayloadType,
		},
		{
			name: "missing receiver authorizer in the challenge",
			require: func(_ *testing.T, f *paymentFixture) types.PaymentRequirements {
				return f.withRequirements(func(requirements *types.PaymentRequirements) {
					delete(requirements.Extra, upto.ExtraReceiverAuthorizer)
				})
			},
			wantReason: ErrPaymentRequirements,
		},
		{
			name: "non-integer withdraw delay",
			require: func(_ *testing.T, f *paymentFixture) types.PaymentRequirements {
				return f.withRequirements(func(requirements *types.PaymentRequirements) {
					requirements.Extra[upto.ExtraWithdrawDelay] = 12.5
				})
			},
			wantReason: ErrPaymentRequirements,
		},
		{
			name: "fee payer this facilitator does not manage",
			require: func(_ *testing.T, f *paymentFixture) types.PaymentRequirements {
				return f.withRequirements(func(requirements *types.PaymentRequirements) {
					requirements.Extra[upto.ExtraFeePayer] = solana.SysVarClockPubkey.String()
				})
			},
			wantReason: ErrFacilitatorMismatch,
		},
		{
			name: "authorized signer is not the receiver authorizer",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{
					"authorizedSigner": solana.SysVarClockPubkey.String(),
				})
			},
			wantReason: ErrReceiverAuthorizer,
		},
		{
			// The mismatch above is the more specific answer, so a malformed
			// receiverAuthorizer only surfaces once the payload agrees with it.
			name: "malformed receiver authorizer the payload agrees with",
			require: func(_ *testing.T, f *paymentFixture) types.PaymentRequirements {
				return f.withRequirements(func(requirements *types.PaymentRequirements) {
					requirements.Extra[upto.ExtraReceiverAuthorizer] = "OtherReceiver111111111111111111111111"
				})
			},
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{
					"authorizedSigner": "OtherReceiver111111111111111111111111",
				})
			},
			wantReason: ErrPaymentRequirements,
		},
		{
			name: "malformed asset",
			require: func(_ *testing.T, f *paymentFixture) types.PaymentRequirements {
				return f.withRequirements(func(requirements *types.PaymentRequirements) {
					requirements.Asset = "NotAMint11111111111111111111111111111"
				})
			},
			wantReason: ErrPaymentRequirements,
		},
		{
			name: "malformed payer",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"from": "NotAPayer11111111111111111111111111111"})
			},
			wantReason: ErrPayerMismatch,
		},
		{
			name: "token program that is not an SPL token program",
			require: func(_ *testing.T, f *paymentFixture) types.PaymentRequirements {
				return f.withRequirements(func(requirements *types.PaymentRequirements) {
					requirements.Extra[upto.ExtraTokenProgram] = solana.SysVarClockPubkey.String()
				})
			},
			wantReason: ErrPaymentRequirements,
		},
		{
			name: "max amount does not match the challenge",
			require: func(_ *testing.T, f *paymentFixture) types.PaymentRequirements {
				return f.withRequirements(func(requirements *types.PaymentRequirements) {
					requirements.Amount = "9999"
				})
			},
			wantReason: ErrAmountMismatch,
		},
		{
			name: "deposit below the ceiling",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"deposit": "9999"})
			},
			wantReason: ErrDepositNotCeiling,
		},
		{
			name: "deposit above the ceiling",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"deposit": "10001"})
			},
			wantReason: ErrDepositNotCeiling,
		},
		{
			name: "non-integer max amount",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"maxAmount": "1.5"})
			},
			wantReason: ErrPayloadAmount,
		},
		{
			name: "non-integer open slot",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"openSlot": "soon"})
			},
			wantReason: ErrChannelSeed,
		},
		{
			name: "non-integer nonce",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"nonce": "-1"})
			},
			wantReason: ErrChannelSeed,
		},
		{
			name: "fractional expiry",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"expiresAt": float64(time.Now().Unix()) + 0.5})
			},
			wantReason: ErrUnsupportedPayloadType,
		},
		{
			name: "fractional activation",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"validAfter": 0.5})
			},
			wantReason: ErrUnsupportedPayloadType,
		},
		{
			name: "not yet active",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"validAfter": time.Now().Unix() + 300})
			},
			wantReason: ErrNotYetActive,
		},
		{
			name: "already expired",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"expiresAt": time.Now().Unix() - 1})
			},
			wantReason: ErrExpired,
		},
		{
			name: "zero expiry",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"expiresAt": 0})
			},
			wantReason: ErrExpired,
		},
		{
			name: "expiry beyond the requirement timeout",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"expiresAt": time.Now().Unix() + 1200})
			},
			wantReason: ErrExpiresAtMismatch,
		},
		{
			name: "channel id that does not match the open",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"channelId": solana.SysVarClockPubkey.String()})
			},
			wantReason: ErrChannelID,
		},
		{
			name: "nonce that does not match the open salt",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"nonce": "43"})
			},
			wantReason: ErrNonce,
		},
		{
			name: "undecodable open transaction",
			payload: func(_ *testing.T, f *paymentFixture) types.PaymentPayload {
				return f.withPayload(map[string]interface{}{"openTransaction": "AAAA"})
			},
			wantReason: ErrOpenTransaction,
		},
		{
			name: "payTo that does not match the sealed distribution",
			require: func(_ *testing.T, f *paymentFixture) types.PaymentRequirements {
				return f.withRequirements(func(requirements *types.PaymentRequirements) {
					requirements.PayTo = solana.SysVarClockPubkey.String()
				})
			},
			wantReason: ErrOpenTransaction,
		},
		{
			name: "stale open slot",
			require: func(_ *testing.T, f *paymentFixture) types.PaymentRequirements {
				return f.withRequirements(func(requirements *types.PaymentRequirements) {
					requirements.Extra[upto.ExtraRecentSlot] = strconv.FormatUint(
						testSlot+paymentchannels.OpenSlotWindow+1, 10)
				})
			},
			wantReason: ErrOpenTransaction,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			signer := newMockSigner(t, 1)
			fixture := newPaymentFixture(t, signer)
			scheme := newScheme(signer, newStubRPC(t), nil)

			payload := fixture.payload
			if test.payload != nil {
				payload = test.payload(t, fixture)
			}
			requirements := fixture.requirements
			if test.require != nil {
				requirements = test.require(t, fixture)
			}

			_, err := scheme.Verify(context.Background(), payload, requirements, nil)

			assert.Equal(t, test.wantReason, verifyErrorReason(t, err))
			assert.Empty(t, signer.sentTransactions(), "rejections never broadcast")
		})
	}
}

func TestVerifyEnforcesTheChannelLifetimeCeiling(t *testing.T) {
	signer := newMockSigner(t, 1)
	fixture := newPaymentFixture(t, signer)
	lifetime := 300
	scheme := newScheme(signer, newStubRPC(t), &Config{MaxChannelLifetimeSecs: &lifetime})

	requirements := fixture.withRequirements(func(requirements *types.PaymentRequirements) {
		requirements.MaxTimeoutSeconds = 600
	})
	_, err := scheme.Verify(context.Background(), fixture.payload, requirements, nil)
	assert.Equal(t, ErrChannelLifetimeExceeded, verifyErrorReason(t, err))

	// A timeout inside the ceiling but an expiry beyond it is also rejected.
	requirements = fixture.withRequirements(func(requirements *types.PaymentRequirements) {
		requirements.MaxTimeoutSeconds = 300
	})
	payload := fixture.withPayload(map[string]interface{}{"expiresAt": time.Now().Unix() + 3000})
	_, err = scheme.Verify(context.Background(), payload, requirements, nil)
	assert.Equal(t, ErrChannelLifetimeExceeded, verifyErrorReason(t, err))
}

// An unset cap must mean "use the default ceiling", not "accept any lifetime", so
// a facilitator cannot be talked into sponsoring rent for a year.
func TestVerifyAppliesTheDefaultLifetimeCeilingWhenUnset(t *testing.T) {
	signer := newMockSigner(t, 1)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, newStubRPC(t), &Config{})

	requirements := fixture.withRequirements(func(requirements *types.PaymentRequirements) {
		requirements.MaxTimeoutSeconds = DefaultMaxChannelLifetimeSecs + 1
	})

	_, err := scheme.Verify(context.Background(), fixture.payload, requirements, nil)

	assert.Equal(t, ErrChannelLifetimeExceeded, verifyErrorReason(t, err))
}

// A limit that can never accept a payment is an operator error, so it surfaces at
// startup rather than as a runtime rejection, matching the TypeScript constructor.
func TestNewUptoSvmSchemeRejectsUnusableLimits(t *testing.T) {
	signer := newMockSigner(t, 1)
	zero := 0
	negative := -1
	zeroUnits := uint32(0)
	zeroSignatures := 0
	zeroSettleLimit := uint32(0)

	assert.PanicsWithValue(t, "upto svm facilitator: signer is required", func() {
		NewUptoSvmScheme(nil, nil)
	})
	assert.Panics(t, func() {
		NewUptoSvmScheme(signer, &Config{MaxChannelLifetimeSecs: &zero})
	}, "a zero lifetime ceiling can never accept a payment")
	assert.Panics(t, func() {
		NewUptoSvmScheme(signer, &Config{MaxChannelLifetimeSecs: &negative})
	})
	assert.Panics(t, func() {
		NewUptoSvmScheme(signer, &Config{MaxComputeUnits: &zeroUnits})
	})
	assert.Panics(t, func() {
		NewUptoSvmScheme(signer, &Config{MaxRequiredSignatures: &zeroSignatures})
	})
	assert.Panics(t, func() {
		NewUptoSvmScheme(signer, &Config{SettleComputeUnitLimit: &zeroSettleLimit})
	}, "a zero settle compute-unit limit can never land a transaction")

	assert.NotPanics(t, func() { NewUptoSvmScheme(signer, nil) }, "an unset config takes defaults")
}

func TestNewUptoSvmSchemeRejectsAPriceAboveTheCap(t *testing.T) {
	signer := newMockSigner(t, 1)
	operatorCap := uint64(2_000)
	atCap := uint64(2_000)
	aboveCap := uint64(2_001)

	assert.NotPanics(t, func() {
		NewUptoSvmScheme(signer, &Config{MaxPriorityFeeMicroLamports: &operatorCap, ComputeUnitPriceMicroLamports: &atCap})
	})
	assert.Panics(t, func() {
		NewUptoSvmScheme(signer, &Config{MaxPriorityFeeMicroLamports: &operatorCap, ComputeUnitPriceMicroLamports: &aboveCap})
	}, "a price above the operator's own ceiling")
}

func TestVerifyRejectsAnUnusableTimeout(t *testing.T) {
	signer := newMockSigner(t, 1)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, newStubRPC(t), nil)

	requirements := fixture.withRequirements(func(requirements *types.PaymentRequirements) {
		requirements.MaxTimeoutSeconds = 0
	})

	_, err := scheme.Verify(context.Background(), fixture.payload, requirements, nil)

	assert.Equal(t, ErrPaymentRequirements, verifyErrorReason(t, err))
}

func TestVerifyRejectsAMalformedRecentSlot(t *testing.T) {
	for _, hint := range []interface{}{"not-a-slot", -1, 1.5, true} {
		signer := newMockSigner(t, 1)
		fixture := newPaymentFixture(t, signer)
		scheme := newScheme(signer, newStubRPC(t), nil)

		requirements := fixture.withRequirements(func(requirements *types.PaymentRequirements) {
			requirements.Extra[upto.ExtraRecentSlot] = hint
		})

		_, err := scheme.Verify(context.Background(), fixture.payload, requirements, nil)

		assert.Equal(t, ErrChannelSeed, verifyErrorReason(t, err),
			"recentSlot %v must fail the challenge rather than re-anchor to the live slot", hint)
	}
}

func TestVerifyFallsBackToTheLiveSlot(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	requirements := fixture.withRequirements(func(requirements *types.PaymentRequirements) {
		delete(requirements.Extra, upto.ExtraRecentSlot)
	})

	response, err := scheme.Verify(context.Background(), fixture.payload, requirements, nil)

	require.NoError(t, err)
	assert.True(t, response.IsValid)
}

func TestSettleRejectsAChargeAboveTheCeiling(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	_, err := scheme.Settle(
		context.Background(),
		fixture.claimPayload(t, 20_000),
		fixture.claimRequirements(20_000),
		nil,
	)

	assert.Equal(t, ErrSettlementExceedsAmount, settleErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions())
	assert.Zero(t, stub.simulations(), "the ceiling is enforced before any RPC")
}

func TestSettleRejectsAPartialChargeWithoutAVoucher(t *testing.T) {
	signer := newMockSigner(t, 1)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, newStubRPC(t), nil)

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.claimRequirements(500), nil)

	assert.Equal(t, ErrMissingVoucher, settleErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions())
}

func TestSettleRejectsAnEmptyVoucher(t *testing.T) {
	signer := newMockSigner(t, 1)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, newStubRPC(t), nil)
	payload := fixture.withPayload(map[string]interface{}{svm.UptoVoucherSignatureField: ""})

	_, err := scheme.Settle(context.Background(), payload, fixture.claimRequirements(500), nil)

	assert.Equal(t, ErrAuthorizerNotConfigured, settleErrorReason(t, err))
}

func TestDepositSettleSimulatesThenBroadcasts(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	// The channel account appears once the open lands.
	signer.onSend = func(*solana.Transaction) {
		stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
	}

	response, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	require.NoError(t, err)

	assert.True(t, response.Success)
	assert.Equal(t, "10000", response.Amount, "the deposit escrows the full ceiling")
	assert.Equal(t, fixture.payerKey.PublicKey().String(), response.Payer)
	assert.Equal(t, 1, stub.simulations(), "the whole lifecycle is simulated before the deposit is locked")
	require.Len(t, signer.sentTransactions(), 1)

	record, err := scheme.ChannelStorage().Get(context.Background(), testNetwork, fixture.channelID.String())
	require.NoError(t, err)
	require.NotNil(t, record, "the channel is indexed for rent cleanup")
	assert.Equal(t, fixture.payTo.String(), record.PayTo)
	assert.Equal(t, solana.TokenProgramID.String(), record.TokenProgram)
	assert.Equal(t, fixture.expiresAt, record.ExpiresAt)
}

// The commitment per read class is a cross-SDK contract: a TypeScript and a Go
// facilitator must judge the same channel from the same view of the chain.
func TestSettleReadsEachRPCClassAtThePolicyCommitment(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	signer.onSend = func(*solana.Transaction) {
		stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
	}

	// Drop the slot hint so the facilitator has to fetch its own anchor.
	requirements := fixture.withRequirements(func(requirements *types.PaymentRequirements) {
		delete(requirements.Extra, upto.ExtraRecentSlot)
	})
	_, err := scheme.Settle(context.Background(), fixture.payload, requirements, nil)
	require.NoError(t, err)

	tests := []struct {
		method string
		want   rpc.CommitmentType
		reason string
	}{
		{
			method: "getAccountInfo",
			want:   upto.StateCommitment,
			reason: "a finalized read would miss a channel opened seconds ago",
		},
		{
			method: "getSlot",
			want:   upto.SlotCommitment,
			reason: "the openSlot anchor must sit in the frame the client pinned",
		},
		{
			method: "simulateTransaction",
			want:   upto.StateCommitment,
			reason: "simulation must see the state the settlement will execute against",
		},
	}

	for _, test := range tests {
		t.Run(test.method, func(t *testing.T) {
			commitments := stub.commitmentsFor(test.method)
			require.NotEmpty(t, commitments, "%s was never called", test.method)
			for _, commitment := range commitments {
				assert.Equal(t, string(test.want), commitment, test.reason)
			}
		})
	}
}

func TestDepositSettleRejectsAnExistingChannel(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)

	assert.Equal(t, ErrChannelAlreadyOpen, settleErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions(), "one authorization opens exactly one channel")
}

func TestDepositSettleDoesNotBroadcastWhenSimulationFails(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.failSimulation(map[string]interface{}{"InstructionError": []interface{}{2, "AccountNotFound"}})

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)

	assert.Equal(t, ErrSettlementSimulation, settleErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions(), "a failed simulation must not escrow the client's deposit")
}

func TestDepositSettleRefusesAnUnusablePayToTokenAccount(t *testing.T) {
	tests := []struct {
		name    string
		breakIt func(signer *mockSigner, fixture *paymentFixture)
		message string
	}{
		{"missing", func(signer *mockSigner, fixture *paymentFixture) {
			delete(signer.tokenAccounts, signer.setTokenAccount(t, fixture.mint, fixture.payTo, 1))
		}, "missing recipient ATA"},
		{"frozen", func(signer *mockSigner, fixture *paymentFixture) {
			signer.setTokenAccount(t, fixture.mint, fixture.payTo, 2)
		}, "is frozen"},
		{"unreadable", func(signer *mockSigner, _ *paymentFixture) {
			signer.accountErr = errors.New("429 too many requests")
		}, "429 too many requests"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			signer := newMockSigner(t, 1)
			stub := newStubRPC(t)
			fixture := newPaymentFixture(t, signer)
			scheme := newScheme(signer, stub, nil)
			signer.onSend = func(*solana.Transaction) {
				stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
			}
			test.breakIt(signer, fixture)

			_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)

			assert.Equal(t, ErrSettlementSimulation, settleErrorReason(t, err))
			assert.ErrorContains(t, err, test.message)
			assert.Empty(t, signer.sentTransactions(), "the deposit must not be escrowed")

			signer.accountErr = nil
			signer.setTokenAccount(t, fixture.mint, fixture.payTo, 1)
			_, err = scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
			require.NoError(t, err, "the same payment settles once the account is usable")
			assert.Len(t, signer.sentTransactions(), 1)
		})
	}
}

func TestDepositSettleReleasesTheCacheOnBroadcastFailure(t *testing.T) {
	signer := newMockSigner(t, 1)
	signer.sendErr = errors.New("blockhash not found")
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	assert.Equal(t, ErrChannelBroadcast, settleErrorReason(t, err))

	record, storageErr := scheme.ChannelStorage().Get(context.Background(), testNetwork, fixture.channelID.String())
	require.NoError(t, storageErr)
	require.Nil(t, record, "a definitive broadcast failure reverts the open row")

	// The deposit cache entry was released, so a retry is not a duplicate.
	_, err = scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	assert.Equal(t, ErrChannelBroadcast, settleErrorReason(t, err))
}

func TestDepositSettleRejectsConcurrentDuplicates(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	// Both requests see a missing channel; only one may broadcast the open.
	signer.onSend = func(*solana.Transaction) {
		stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
	}
	entered, release := stub.blockFirstSimulation()
	inFlight := make(chan error, 1)
	go func() {
		_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
		inFlight <- err
	}()
	<-entered

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	assert.Equal(t, ErrDuplicateSettlement, settleErrorReason(t, err))

	release()
	require.NoError(t, <-inFlight)
	assert.Len(t, signer.sentTransactions(), 1, "one authorization opens exactly one channel")
}

func TestDepositSettleReportsAnUnboundChannel(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	signer.onSend = func(*solana.Transaction) {
		// A channel whose deposit does not match the authorization.
		account := fixture.openChannel()
		account.Deposit = 1
		stub.setAccount(fixture.channelID.String(), account.encode(t))
	}

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)

	assert.Equal(t, ErrChannelState, settleErrorReason(t, err))
	record, storageErr := scheme.ChannelStorage().Get(context.Background(), testNetwork, fixture.channelID.String())
	require.NoError(t, storageErr)
	assert.NotNil(t, record, "the channel stays indexed so its rent is still recoverable")
}

func TestClaimSettleDistributesTheMeteredAmount(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	response, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	require.NoError(t, err)

	assert.True(t, response.Success)
	assert.Equal(t, "1858", response.Amount)
	assert.Equal(t, fixture.payerKey.PublicKey().String(), response.Payer)

	sent := signer.sentTransactions()
	require.Len(t, sent, 1)
	programs := instructionPrograms(t, sent[0])
	assert.Equal(t, []solana.PublicKey{
		paymentchannels.Ed25519ProgramID, paymentchannels.ProgramID, paymentchannels.ProgramID,
	}, programs, "the voucher precompile must immediately precede settle_and_seal")
	assert.Equal(t, solana.MessageVersionV1, sent[0].Message.GetVersion())
}

func TestClaimSettleRefusesAnUnusablePayToTokenAccount(t *testing.T) {
	tests := []struct {
		name    string
		breakIt func(signer *mockSigner, fixture *paymentFixture)
		message string
	}{
		{"missing", func(signer *mockSigner, fixture *paymentFixture) {
			delete(signer.tokenAccounts, signer.setTokenAccount(t, fixture.mint, fixture.payTo, 1))
		}, "missing recipient ATA"},
		{"frozen", func(signer *mockSigner, fixture *paymentFixture) {
			signer.setTokenAccount(t, fixture.mint, fixture.payTo, 2)
		}, "is frozen"},
		{"unreadable", func(signer *mockSigner, _ *paymentFixture) {
			signer.accountErr = errors.New("429 too many requests")
		}, "429 too many requests"},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			signer := newMockSigner(t, 1)
			stub := newStubRPC(t)
			fixture := newPaymentFixture(t, signer)
			scheme := newScheme(signer, stub, nil)
			stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
			test.breakIt(signer, fixture)

			_, err := scheme.Settle(context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil)

			assert.Equal(t, ErrSettlementSimulation, settleErrorReason(t, err))
			assert.ErrorContains(t, err, test.message)
			assert.Empty(t, signer.sentTransactions(), "the channel must stay open")

			signer.accountErr = nil
			signer.setTokenAccount(t, fixture.mint, fixture.payTo, 1)
			_, err = scheme.Settle(context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil)
			require.NoError(t, err, "the same claim settles once the account is usable")
			assert.Len(t, signer.sentTransactions(), 1)
		})
	}
}

func TestClaimSettleIgnoresAccountsThatCannotLoseThePayment(t *testing.T) {
	tests := []struct {
		name   string
		amount uint64
		owner  func(fixture *paymentFixture) solana.PublicKey
	}{
		{"the payer closed their own account", 1858, func(f *paymentFixture) solana.PublicKey { return f.payerKey.PublicKey() }},
		{"a zero charge pays payTo nothing", 0, func(f *paymentFixture) solana.PublicKey { return f.payTo }},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			signer := newMockSigner(t, 1)
			stub := newStubRPC(t)
			fixture := newPaymentFixture(t, signer)
			scheme := newScheme(signer, stub, nil)
			stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
			delete(signer.tokenAccounts, signer.setTokenAccount(t, fixture.mint, test.owner(fixture), 1))

			_, err := scheme.Settle(
				context.Background(), fixture.claimPayload(t, test.amount), fixture.claimRequirements(test.amount), nil,
			)

			require.NoError(t, err)
			assert.Len(t, signer.sentTransactions(), 1)
		})
	}
}

func intPtr(v int) *int { return &v }

func TestResolveFacilitatorTransactionVersion(t *testing.T) {
	assert.Equal(t, DefaultFacilitatorTransactionVersion, resolveFacilitatorTransactionVersion(nil))
	assert.Equal(t, 0, resolveFacilitatorTransactionVersion(intPtr(paymentchannels.FacilitatorTransactionVersion0)))
	assert.Equal(t, 1, resolveFacilitatorTransactionVersion(intPtr(paymentchannels.FacilitatorTransactionVersion1)))
}

func TestInvalidFacilitatorTransactionVersionPanicsAtConstruction(t *testing.T) {
	for _, version := range []int{-1, 2, 3} {
		assert.Panics(t, func() {
			NewUptoSvmScheme(newMockSigner(t, 1), &Config{FacilitatorTransactionVersion: intPtr(version)})
		}, "version %d", version)
		assert.Panics(t, func() {
			NewRentCleanupManager(RentCleanupConfig{FacilitatorTransactionVersion: intPtr(version)})
		}, "version %d", version)
	}
}

func TestClaimSettleHonoursTheConfiguredFacilitatorTransactionVersion(t *testing.T) {
	tests := []struct {
		name        string
		version     *int
		wantVersion solana.MessageVersion
		wantBudget  bool
	}{
		{"unset defaults to v1", nil, solana.MessageVersionV1, false},
		{"explicit v1", intPtr(paymentchannels.FacilitatorTransactionVersion1), solana.MessageVersionV1, false},
		{"explicit v0", intPtr(paymentchannels.FacilitatorTransactionVersion0), solana.MessageVersionV0, true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			signer := newMockSigner(t, 1)
			stub := newStubRPC(t)
			fixture := newPaymentFixture(t, signer)
			scheme := newScheme(signer, stub, &Config{FacilitatorTransactionVersion: test.version})
			stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

			response, err := scheme.Settle(
				context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
			)
			require.NoError(t, err)
			require.True(t, response.Success)

			sent := signer.sentTransactions()
			require.Len(t, sent, 1)
			assert.Equal(t, test.wantVersion, sent[0].Message.GetVersion())

			hasBudget := false
			for _, program := range instructionPrograms(t, sent[0]) {
				if program.Equals(solana.ComputeBudget) {
					hasBudget = true
				}
			}
			assert.Equal(t, test.wantBudget, hasBudget,
				"v0 carries ComputeBudget instructions; v1 carries the budget inline")
		})
	}
}

func TestClaimSettleSealsAZeroChargeWithoutAPrecompile(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	response, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 0), fixture.claimRequirements(0), nil,
	)
	require.NoError(t, err)

	assert.True(t, response.Success)
	assert.Equal(t, "0", response.Amount)

	sent := signer.sentTransactions()
	require.Len(t, sent, 1)
	assert.Equal(t, []solana.PublicKey{
		paymentchannels.ProgramID, paymentchannels.ProgramID,
	}, instructionPrograms(t, sent[0]),
		"a zero charge seals at the watermark, which the program rejects with a voucher")
}

// transactionConfigData extracts the mandatory v1 config from a settlement.
func transactionConfigData(t *testing.T, tx *solana.Transaction) (limit uint32, price uint64) {
	t.Helper()
	require.Equal(t, solana.MessageVersionV1, tx.Message.GetVersion())
	require.NotNil(t, tx.Message.TransactionConfig.ComputeUnitLimit)
	require.NotNil(t, tx.Message.TransactionConfig.LoadedAccountsDataSizeLimit)
	limit = *tx.Message.TransactionConfig.ComputeUnitLimit
	if tx.Message.TransactionConfig.PriorityFee != nil {
		price = *tx.Message.TransactionConfig.PriorityFee
	}
	return limit, price
}

func TestClaimSettleUsesTheConfiguredComputeBudget(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	settleLimit := uint32(123_456)
	price := uint64(7)
	scheme := newScheme(signer, stub, &Config{
		SettleComputeUnitLimit:        &settleLimit,
		ComputeUnitPriceMicroLamports: &price,
	})
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	_, err := scheme.Settle(context.Background(), fixture.claimPayload(t, 0), fixture.claimRequirements(0), nil)
	require.NoError(t, err)

	sent := signer.sentTransactions()
	require.Len(t, sent, 1)
	limit, gotPrice := transactionConfigData(t, sent[0])
	assert.Equal(t, settleLimit, limit)
	assert.Equal(t, uint64(1), gotPrice)
	require.NotNil(t, sent[0].Message.TransactionConfig.LoadedAccountsDataSizeLimit)
	assert.Equal(t, paymentchannels.DefaultSettleLoadedAccountsDataSizeLimit, *sent[0].Message.TransactionConfig.LoadedAccountsDataSizeLimit)
}

func TestClaimSettleUsesTheConfiguredLoadedAccountsDataBudget(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	loadedLimit := uint32(2_097_152)
	scheme := newScheme(signer, stub, &Config{SettleLoadedAccountsDataSizeLimit: &loadedLimit})
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	_, err := scheme.Settle(context.Background(), fixture.claimPayload(t, 0), fixture.claimRequirements(0), nil)
	require.NoError(t, err)

	sent := signer.sentTransactions()
	require.Len(t, sent, 1)
	require.NotNil(t, sent[0].Message.TransactionConfig.LoadedAccountsDataSizeLimit)
	assert.Equal(t, loadedLimit, *sent[0].Message.TransactionConfig.LoadedAccountsDataSizeLimit)
}

func TestClaimSettleOmitsComputeUnitPriceWhenZero(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	price := uint64(0)
	scheme := newScheme(signer, stub, &Config{ComputeUnitPriceMicroLamports: &price})
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	_, err := scheme.Settle(context.Background(), fixture.claimPayload(t, 0), fixture.claimRequirements(0), nil)
	require.NoError(t, err)

	sent := signer.sentTransactions()
	require.Len(t, sent, 1)
	assert.Equal(t, []solana.PublicKey{paymentchannels.ProgramID, paymentchannels.ProgramID},
		instructionPrograms(t, sent[0]), "v1 settlement has no ComputeBudget instructions")
	assert.Nil(t, sent[0].Message.TransactionConfig.PriorityFee)
}

// Rent cleanup reads the index written at open; a claim on an already-open
// channel must not drop that row.
func TestClaimSettleKeepsTheOpenIndexForCleanup(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	signer.onSend = func(*solana.Transaction) {
		stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
	}

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	require.NoError(t, err)

	_, err = scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	require.NoError(t, err)

	record, err := scheme.ChannelStorage().Get(context.Background(), testNetwork, fixture.channelID.String())
	require.NoError(t, err)
	require.NotNil(t, record, "the open index must survive claim settlement")
	assert.Equal(t, fixture.payTo.String(), record.PayTo)
	assert.Equal(t, solana.TokenProgramID.String(), record.TokenProgram)
	assert.Equal(t, fixture.expiresAt, record.ExpiresAt)
	assert.Equal(t, testNetwork, record.Network)
}

// A deposit must never broadcast without a durable index: an open that
// reaches the chain unindexed can never be found by rent cleanup, so the
// facilitator refuses to broadcast rather than risk stranding its rent.
func TestDepositSettleFailsClosedWhenChannelStorageFails(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, &Config{
		ChannelStorage: failingStorage{},
	})

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)

	assert.Equal(t, ErrChannelBroadcast, settleErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions(), "nothing may reach the chain without a durable index")
}

// A retry after a transient storage failure must succeed once storage
// recovers: the deposit-scoped dedup key must not have been left in flight.
func TestDepositSettleSucceedsOnRetryAfterAStorageFailure(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	storage := &toggleableStorage{failing: true, inner: paymentchannels.NewInMemoryPaymentChannelStorage()}
	scheme := newScheme(signer, stub, &Config{ChannelStorage: storage})
	signer.onSend = func(*solana.Transaction) {
		stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
	}

	_, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	require.Error(t, err)

	storage.failing = false
	response, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)

	require.NoError(t, err)
	assert.True(t, response.Success)
}

func TestClaimSettleRejectsAForgedVoucher(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	// A voucher for a smaller amount replayed against a larger charge.
	payload := fixture.withPayload(map[string]interface{}{
		svm.UptoVoucherSignatureField: fixture.voucher(t, 1),
	})

	_, err := scheme.Settle(context.Background(), payload, fixture.claimRequirements(9_000), nil)

	assert.Equal(t, ErrVoucherSignature, settleErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions())
}

func TestClaimSettleRejectsAnUnboundChannel(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	tests := []struct {
		name    string
		account func(f *paymentFixture) *channelAccount
	}{
		{
			name:    "channel does not exist",
			account: func(*paymentFixture) *channelAccount { return nil },
		},
		{
			name: "channel already sealed",
			account: func(f *paymentFixture) *channelAccount {
				account := f.openChannel()
				account.Status = generated.ChannelStatus_Sealed
				return &account
			},
		},
		{
			name: "distribution does not match payTo",
			account: func(f *paymentFixture) *channelAccount {
				account := f.openChannel()
				account.Splits = []paymentchannels.Split{
					{Recipient: solana.SysVarClockPubkey.String(), BPS: paymentchannels.BasisPointsDenominator},
				}
				return &account
			},
		},
		{
			name: "authorized signer rotated onchain",
			account: func(f *paymentFixture) *channelAccount {
				account := f.openChannel()
				account.AuthorizedSigner = solana.SysVarClockPubkey
				return &account
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			stub.deleteAccount(fixture.channelID.String())
			if account := test.account(fixture); account != nil {
				stub.setAccount(fixture.channelID.String(), account.encode(t))
			}

			_, err := scheme.Settle(
				context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
			)

			assert.Equal(t, ErrChannelState, settleErrorReason(t, err))
			assert.Empty(t, signer.sentTransactions())
		})
	}
}

// The voucher is the only authorization for a partial charge, so every field it
// commits to must be bound: the signing key, the channel, and the deadline.
func TestClaimSettleRejectsVoucherBindingTampering(t *testing.T) {
	attacker, err := solana.NewRandomPrivateKey()
	require.NoError(t, err)
	otherChannel, err := solana.NewRandomPrivateKey()
	require.NoError(t, err)

	tests := []struct {
		name    string
		voucher func(t *testing.T, fixture *paymentFixture) string
	}{
		{
			name: "signed by a key that is not the authorized signer",
			voucher: func(t *testing.T, fixture *paymentFixture) string {
				return fixture.voucherSignedBy(t, attacker, fixture.channelID, 1858, fixture.expiresAt)
			},
		},
		{
			name: "signed for a different channel",
			voucher: func(t *testing.T, fixture *paymentFixture) string {
				return fixture.voucherSignedBy(
					t, fixture.authorizer, otherChannel.PublicKey(), 1858, fixture.expiresAt,
				)
			},
		},
		{
			name: "signed for a different deadline",
			voucher: func(t *testing.T, fixture *paymentFixture) string {
				return fixture.voucherSignedBy(
					t, fixture.authorizer, fixture.channelID, 1858, fixture.expiresAt-3600,
				)
			},
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			signer := newMockSigner(t, 1)
			stub := newStubRPC(t)
			fixture := newPaymentFixture(t, signer)
			scheme := newScheme(signer, stub, nil)
			stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

			payload := fixture.withPayload(map[string]interface{}{
				svm.UptoVoucherSignatureField: test.voucher(t, fixture),
			})

			_, err := scheme.Settle(context.Background(), payload, fixture.claimRequirements(1858), nil)

			assert.Equal(t, ErrVoucherSignature, settleErrorReason(t, err))
			assert.Empty(t, signer.sentTransactions())
		})
	}
}

func TestClaimSettleRejectsMalformedVoucherSignatures(t *testing.T) {
	tests := []struct {
		name    string
		voucher string
	}{
		{name: "not base58", voucher: "not-a-signature!!"},
		{name: "base58 but too short", voucher: solana.PublicKey{}.String()},
		{name: "all zero bytes", voucher: solana.Signature{}.String()},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			signer := newMockSigner(t, 1)
			stub := newStubRPC(t)
			fixture := newPaymentFixture(t, signer)
			scheme := newScheme(signer, stub, nil)
			stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

			payload := fixture.withPayload(map[string]interface{}{
				svm.UptoVoucherSignatureField: test.voucher,
			})

			_, err := scheme.Settle(context.Background(), payload, fixture.claimRequirements(1858), nil)

			assert.Equal(t, ErrVoucherSignature, settleErrorReason(t, err))
			assert.Empty(t, signer.sentTransactions())
		})
	}
}

// The claim path re-checks the authorization window itself rather than trusting
// an earlier verify, so the boundaries are enforced there too.
func TestClaimSettleEnforcesTheAuthorizationWindow(t *testing.T) {
	tests := []struct {
		name      string
		mutate    func(payload map[string]interface{}, now int64) int64
		wantError string
	}{
		{
			name: "expiring exactly now",
			mutate: func(payload map[string]interface{}, now int64) int64 {
				payload["expiresAt"] = now
				return now
			},
			wantError: ErrExpired,
		},
		{
			name: "not yet active",
			mutate: func(payload map[string]interface{}, now int64) int64 {
				payload["validAfter"] = now + 60
				return 0
			},
			wantError: ErrNotYetActive,
		},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			signer := newMockSigner(t, 1)
			stub := newStubRPC(t)
			fixture := newPaymentFixture(t, signer)
			scheme := newScheme(signer, stub, nil)
			stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

			payload := fixture.claimPayload(t, 1858)
			// Re-sign over the mutated deadline so the window, not the
			// signature, is what rejects the claim.
			if expiresAt := test.mutate(payload.Payload, time.Now().Unix()); expiresAt != 0 {
				payload.Payload[svm.UptoVoucherSignatureField] = fixture.voucherSignedBy(
					t, fixture.authorizer, fixture.channelID, 1858, expiresAt,
				)
			}

			_, err := scheme.Settle(context.Background(), payload, fixture.claimRequirements(1858), nil)

			assert.Equal(t, test.wantError, settleErrorReason(t, err))
			assert.Empty(t, signer.sentTransactions())
		})
	}
}

// A client that injects a voucher into a deposit-phase payload is routed to the
// claim path, where the missing channel stops it before anything is broadcast.
func TestDepositSettleIgnoresAnInjectedVoucher(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	_, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, fixture.deposit), fixture.requirements, nil,
	)

	assert.Equal(t, ErrChannelState, settleErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions(), "an injected voucher must never open a channel")
}

func TestClaimSettleDeduplicatesPerChannel(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	_, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	require.NoError(t, err)

	// A different valid amount for the same channel is still a duplicate.
	_, err = scheme.Settle(
		context.Background(), fixture.claimPayload(t, 900), fixture.claimRequirements(900), nil,
	)
	assert.Equal(t, ErrDuplicateSettlement, settleErrorReason(t, err))
	assert.Len(t, signer.sentTransactions(), 1, "only one settle_and_seal reaches the chain")
}

func TestClaimSettleDoesNotCacheRejectedRequests(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	forged := fixture.withPayload(map[string]interface{}{
		svm.UptoVoucherSignatureField: fixture.voucher(t, 1),
	})
	_, err := scheme.Settle(context.Background(), forged, fixture.claimRequirements(9_000), nil)
	require.Error(t, err)

	// The rejected attempt must not block the legitimate claim.
	response, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	require.NoError(t, err)
	assert.True(t, response.Success)
}

func TestClaimSettleKeepsTheCacheWhenBroadcastIsUnconfirmed(t *testing.T) {
	signer := newMockSigner(t, 1)
	signer.sendErr = errors.New("node is behind")
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	_, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	assert.Equal(t, ErrSettlementPending, settleErrorReason(t, err))

	signer.sendErr = nil
	response, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	require.NoError(t, err, "the retry reconciles the recorded signature instead of broadcasting again")
	assert.True(t, response.Success)
	assert.Empty(t, signer.sentTransactions())
}

func TestDepositCacheDoesNotBlockTheLaterClaim(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	signer.onSend = func(*solana.Transaction) {
		stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))
	}

	deposit, err := scheme.Settle(context.Background(), fixture.payload, fixture.requirements, nil)
	require.NoError(t, err)
	require.True(t, deposit.Success)

	claim, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)
	require.NoError(t, err)
	assert.True(t, claim.Success)
	assert.Len(t, signer.sentTransactions(), 2, "the deposit and the claim are separate transactions")
}

func TestClaimSettleRejectsAForeignAuthorizer(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	payload := fixture.withPayload(map[string]interface{}{
		"authorizedSigner":            solana.SysVarClockPubkey.String(),
		svm.UptoVoucherSignatureField: fixture.voucher(t, 1858),
	})

	_, err := scheme.Settle(context.Background(), payload, fixture.claimRequirements(1858), nil)

	assert.Equal(t, ErrReceiverAuthorizer, settleErrorReason(t, err))
}

func TestClaimSettleRejectsAnExpiredAuthorization(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	payload := fixture.claimPayload(t, 1858)
	payload.Payload["expiresAt"] = time.Now().Unix() - 1

	_, err := scheme.Settle(context.Background(), payload, fixture.claimRequirements(1858), nil)

	assert.Equal(t, ErrExpired, settleErrorReason(t, err))
	assert.Empty(t, signer.sentTransactions())
}

func TestSettleSucceedsWhenChannelStorageFails(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, &Config{
		ChannelStorage: failingStorage{},
	})
	stub.setAccount(fixture.channelID.String(), fixture.openChannel().encode(t))

	response, err := scheme.Settle(
		context.Background(), fixture.claimPayload(t, 1858), fixture.claimRequirements(1858), nil,
	)

	require.NoError(t, err, "cleanup bookkeeping never turns a charged payment into a failure")
	assert.True(t, response.Success)
}

func TestNewRentCleanupManagerUsesSchemeChannelStorage(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	storage := paymentchannels.NewInMemoryPaymentChannelStorage()
	injected := newScheme(signer, stub, &Config{ChannelStorage: storage})
	assert.Same(t, storage, injected.ChannelStorage())
	require.NotNil(t, injected.NewRentCleanupManager(testNetwork))
}

// failingStorage rejects every write so storage-failure paths can be exercised.
type failingStorage struct{}

func (failingStorage) RecordOpen(context.Context, paymentchannels.PaymentChannelRecord) (paymentchannels.PaymentChannelOpenWrite, error) {
	return paymentchannels.PaymentChannelOpenWrite{}, errors.New("storage unavailable")
}

func (failingStorage) RevertOpen(context.Context, paymentchannels.PaymentChannelOpenWrite) error {
	return errors.New("storage unavailable")
}

func (failingStorage) RecordActivity(context.Context, ...paymentchannels.PaymentChannelRecord) error {
	return errors.New("storage unavailable")
}

func (failingStorage) Get(context.Context, string, string) (*paymentchannels.PaymentChannelRecord, error) {
	return nil, errors.New("storage unavailable")
}

func (failingStorage) List(context.Context, string) ([]paymentchannels.PaymentChannelRecord, error) {
	return nil, errors.New("storage unavailable")
}

func (failingStorage) Delete(context.Context, string, string) error {
	return errors.New("storage unavailable")
}

// toggleableStorage lets a test flip storage from failing to healthy between
// two settle calls, to prove a retry is not left permanently blocked.
type toggleableStorage struct {
	failing bool
	inner   *paymentchannels.InMemoryPaymentChannelStorage
}

func (s *toggleableStorage) RecordOpen(ctx context.Context, record paymentchannels.PaymentChannelRecord) (paymentchannels.PaymentChannelOpenWrite, error) {
	if s.failing {
		return paymentchannels.PaymentChannelOpenWrite{}, errors.New("storage unavailable")
	}
	return s.inner.RecordOpen(ctx, record)
}

func (s *toggleableStorage) RevertOpen(ctx context.Context, write paymentchannels.PaymentChannelOpenWrite) error {
	if s.failing {
		return errors.New("storage unavailable")
	}
	return s.inner.RevertOpen(ctx, write)
}

func (s *toggleableStorage) RecordActivity(ctx context.Context, records ...paymentchannels.PaymentChannelRecord) error {
	if s.failing {
		return errors.New("storage unavailable")
	}
	return s.inner.RecordActivity(ctx, records...)
}

func (s *toggleableStorage) Get(ctx context.Context, network, channelID string) (*paymentchannels.PaymentChannelRecord, error) {
	return s.inner.Get(ctx, network, channelID)
}

func (s *toggleableStorage) List(ctx context.Context, network string) ([]paymentchannels.PaymentChannelRecord, error) {
	return s.inner.List(ctx, network)
}

func (s *toggleableStorage) Delete(ctx context.Context, network, channelID string) error {
	return s.inner.Delete(ctx, network, channelID)
}

// instructionPrograms lists the program invoked by each top-level instruction.
func instructionPrograms(t *testing.T, tx *solana.Transaction) []solana.PublicKey {
	t.Helper()
	programs := make([]solana.PublicKey, 0, len(tx.Message.Instructions))
	for _, instruction := range tx.Message.Instructions {
		program, err := tx.Message.Program(instruction.ProgramIDIndex)
		require.NoError(t, err)
		programs = append(programs, program)
	}
	return programs
}

type testAuthorizerSigner struct {
	key solana.PrivateKey
}

func (a *testAuthorizerSigner) Address() solana.PublicKey {
	return a.key.PublicKey()
}

func (a *testAuthorizerSigner) SignMessage(_ context.Context, message []byte) ([]byte, error) {
	signature, err := a.key.Sign(message)
	if err != nil {
		return nil, err
	}
	return signature[:], nil
}

func identityResolver(identity string) ResolveCallerIdentity {
	return func(DelegatedSettleContext) (string, error) {
		return identity, nil
	}
}

type delegatedFixture struct {
	signer     *mockSigner
	stub       *stubRPC
	fixture    *paymentFixture
	scheme     *UptoSvmScheme
	authorizer *testAuthorizerSigner
}

func newDelegatedFixture(t *testing.T, resolve ResolveCallerIdentity) *delegatedFixture {
	t.Helper()
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	authorizerKey, err := solana.NewRandomPrivateKey()
	require.NoError(t, err)
	authorizer := &testAuthorizerSigner{key: authorizerKey}
	scheme := newScheme(signer, stub, &Config{
		AuthorizerSigner:      authorizer,
		ResolveCallerIdentity: resolve,
	})
	fixture := newPaymentFixtureWithAuthorizer(t, signer, authorizerKey)
	return &delegatedFixture{
		signer:     signer,
		stub:       stub,
		fixture:    fixture,
		scheme:     scheme,
		authorizer: authorizer,
	}
}

func (d *delegatedFixture) storedRecord(t *testing.T) *paymentchannels.PaymentChannelRecord {
	t.Helper()
	record, err := d.scheme.ChannelStorage().Get(context.Background(), testNetwork, d.fixture.channelID.String())
	require.NoError(t, err)
	return record
}

func (d *delegatedFixture) depositPayload() types.PaymentPayload {
	return d.fixture.withPayload(map[string]interface{}{svm.UptoPayloadTypeField: svm.UptoPayloadTypeDeposit})
}

func (d *delegatedFixture) claimPayload() types.PaymentPayload {
	return d.fixture.withPayload(map[string]interface{}{svm.UptoPayloadTypeField: svm.UptoPayloadTypeClaim})
}

func (d *delegatedFixture) openOnSend(t *testing.T) {
	d.signer.onSend = func(*solana.Transaction) {
		d.stub.setAccount(d.fixture.channelID.String(), d.fixture.openChannel().encode(t))
	}
}

func TestGetExtraIncludesReceiverAuthorizerOnlyWhenAuthorizerSignerIsSet(t *testing.T) {
	signer := newMockSigner(t, 1)
	scheme := newScheme(signer, newStubRPC(t), nil)
	extra := scheme.GetExtra(testNetwork)
	require.NotNil(t, extra)
	_, hasAuthorizer := extra[upto.ExtraReceiverAuthorizer]
	assert.False(t, hasAuthorizer)

	authorizerKey, err := solana.NewRandomPrivateKey()
	require.NoError(t, err)
	delegated := NewUptoSvmScheme(signer, &Config{
		AuthorizerSigner:      &testAuthorizerSigner{key: authorizerKey},
		ResolveCallerIdentity: identityResolver("svc-1"),
	})
	delegatedExtra := delegated.GetExtra(testNetwork)
	assert.Equal(t, authorizerKey.PublicKey().String(), delegatedExtra[upto.ExtraReceiverAuthorizer])
	assert.Contains(t, delegatedExtra, upto.ExtraFeePayer)
}

func TestNewUptoSvmSchemeRequiresResolveCallerIdentityWithAuthorizer(t *testing.T) {
	signer := newMockSigner(t, 1)
	authorizerKey, err := solana.NewRandomPrivateKey()
	require.NoError(t, err)
	assert.Panics(t, func() {
		NewUptoSvmScheme(signer, &Config{AuthorizerSigner: &testAuthorizerSigner{key: authorizerKey}})
	})
}

func TestChannelStorageCallerIdentityConflict(t *testing.T) {
	storage := paymentchannels.NewInMemoryPaymentChannelStorage()
	ctx := context.Background()
	expiresAt := time.Now().Add(time.Hour).Unix()
	write, err := storage.RecordOpen(ctx, paymentchannels.PaymentChannelRecord{
		ChannelID: "ch-1", Network: testNetwork, CallerIdentity: "svc-1", ExpiresAt: expiresAt, LastActivityAt: time.Now(),
	})
	require.NoError(t, err)
	err = paymentchannels.CheckOpenBindings(paymentchannels.PaymentChannelRecord{
		ChannelID: "ch-1", Network: testNetwork, CallerIdentity: "svc-2",
	}, write.Record)
	require.ErrorIs(t, err, paymentchannels.ErrCallerIdentityConflict)

	got, err := storage.Get(ctx, testNetwork, "ch-1")
	require.NoError(t, err)
	require.NotNil(t, got)
	assert.Equal(t, "svc-1", got.CallerIdentity)
}

func TestDelegatedSettleRoutesFullChargeTypeClaimAsClaim(t *testing.T) {
	d := newDelegatedFixture(t, identityResolver("svc-1"))
	d.openOnSend(t)

	_, err := d.scheme.Settle(context.Background(), d.depositPayload(), d.fixture.requirements, nil)
	require.NoError(t, err)
	assert.Equal(t, 1, len(d.signer.sentTransactions()))

	d.stub.setAccount(d.fixture.channelID.String(), d.fixture.openChannel().encode(t))
	sentBefore := len(d.signer.sentTransactions())

	response, err := d.scheme.Settle(context.Background(), d.claimPayload(), d.fixture.requirements, nil)
	require.NoError(t, err)
	assert.True(t, response.Success)
	assert.Equal(t, "10000", response.Amount)
	assert.Equal(t, sentBefore+1, len(d.signer.sentTransactions()), "claim must not re-broadcast open")
	binding := d.storedRecord(t)
	require.NotNil(t, binding)
	assert.Equal(t, "svc-1", binding.CallerIdentity)
}

func TestDelegatedSettleRejectsMissingType(t *testing.T) {
	d := newDelegatedFixture(t, identityResolver("svc-1"))

	_, err := d.scheme.Settle(context.Background(), d.fixture.payload, d.fixture.requirements, nil)
	assert.Equal(t, ErrPayloadType, settleErrorReason(t, err))
	assert.Empty(t, d.signer.sentTransactions())
}

func TestDelegatedSettleRejectsClientSuppliedTypeAtVerify(t *testing.T) {
	d := newDelegatedFixture(t, identityResolver("svc-1"))

	_, err := d.scheme.Verify(context.Background(), d.depositPayload(), d.fixture.requirements, nil)
	assert.Equal(t, ErrPayloadType, verifyErrorReason(t, err))
}

func TestDelegatedSettleSignsAndSettlesMatchingIdentities(t *testing.T) {
	var steps []DelegatedSettleStep
	resolve := func(ctx DelegatedSettleContext) (string, error) {
		steps = append(steps, ctx.Step)
		return "svc-1", nil
	}
	d := newDelegatedFixture(t, resolve)
	d.openOnSend(t)

	_, err := d.scheme.Settle(context.Background(), d.depositPayload(), d.fixture.requirements, nil)
	require.NoError(t, err)
	binding := d.storedRecord(t)
	require.NotNil(t, binding)
	assert.Equal(t, "svc-1", binding.CallerIdentity)

	d.stub.setAccount(d.fixture.channelID.String(), d.fixture.openChannel().encode(t))

	response, err := d.scheme.Settle(context.Background(), d.claimPayload(), d.fixture.claimRequirements(1858), nil)
	require.NoError(t, err)
	assert.True(t, response.Success)
	assert.Equal(t, "1858", response.Amount)
	assert.Equal(t, []DelegatedSettleStep{DelegatedSettleStepDeposit, DelegatedSettleStepClaim}, steps)
	binding = d.storedRecord(t)
	require.NotNil(t, binding)
	assert.Equal(t, "svc-1", binding.CallerIdentity)
}

func TestDelegatedSettleRejectsDifferentIdentityWithoutBroadcasting(t *testing.T) {
	calls := 0
	resolve := func(DelegatedSettleContext) (string, error) {
		calls++
		if calls == 1 {
			return "svc-1", nil
		}
		return "svc-2", nil
	}
	d := newDelegatedFixture(t, resolve)
	d.openOnSend(t)

	_, err := d.scheme.Settle(context.Background(), d.depositPayload(), d.fixture.requirements, nil)
	require.NoError(t, err)
	sentBefore := len(d.signer.sentTransactions())
	accountReadsBefore := len(d.stub.commitmentsFor("getAccountInfo"))

	_, err = d.scheme.Settle(context.Background(), d.claimPayload(), d.fixture.claimRequirements(1858), nil)
	assert.Equal(t, ErrDelegatedSettleUnauthenticated, settleErrorReason(t, err))
	assert.Equal(t, sentBefore, len(d.signer.sentTransactions()))
	assert.Equal(t, accountReadsBefore, len(d.stub.commitmentsFor("getAccountInfo")), "claim must not fetch the channel before identity match")
}

func TestDelegatedSettleRejectsClaimWithNoStoredBinding(t *testing.T) {
	d := newDelegatedFixture(t, identityResolver("svc-1"))

	_, err := d.scheme.Settle(context.Background(), d.claimPayload(), d.fixture.claimRequirements(1858), nil)
	assert.Equal(t, ErrDelegatedSettleUnauthenticated, settleErrorReason(t, err))
	assert.Empty(t, d.signer.sentTransactions())
	assert.Empty(t, d.stub.commitmentsFor("getAccountInfo"))
}

type failingGetChannelStorage struct {
	inner  *paymentchannels.InMemoryPaymentChannelStorage
	getErr error
}

func (s *failingGetChannelStorage) RecordOpen(ctx context.Context, record paymentchannels.PaymentChannelRecord) (paymentchannels.PaymentChannelOpenWrite, error) {
	return s.inner.RecordOpen(ctx, record)
}

func (s *failingGetChannelStorage) RevertOpen(ctx context.Context, write paymentchannels.PaymentChannelOpenWrite) error {
	return s.inner.RevertOpen(ctx, write)
}

func (s *failingGetChannelStorage) RecordActivity(ctx context.Context, records ...paymentchannels.PaymentChannelRecord) error {
	return s.inner.RecordActivity(ctx, records...)
}

func (s *failingGetChannelStorage) Get(context.Context, string, string) (*paymentchannels.PaymentChannelRecord, error) {
	return nil, s.getErr
}

func (s *failingGetChannelStorage) List(ctx context.Context, network string) ([]paymentchannels.PaymentChannelRecord, error) {
	return s.inner.List(ctx, network)
}

func (s *failingGetChannelStorage) Delete(ctx context.Context, network, channelID string) error {
	return s.inner.Delete(ctx, network, channelID)
}

func TestDelegatedSettleRejectsClaimWhenAuthStoreGetFails(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	authorizerKey, err := solana.NewRandomPrivateKey()
	require.NoError(t, err)
	authorizer := &testAuthorizerSigner{key: authorizerKey}
	scheme := newScheme(signer, stub, &Config{
		AuthorizerSigner:      authorizer,
		ResolveCallerIdentity: identityResolver("svc-1"),
		ChannelStorage: &failingGetChannelStorage{
			inner:  paymentchannels.NewInMemoryPaymentChannelStorage(),
			getErr: errors.New("store down"),
		},
	})
	fixture := newPaymentFixtureWithAuthorizer(t, signer, authorizerKey)

	_, err = scheme.Settle(context.Background(), fixture.withPayload(map[string]interface{}{
		svm.UptoPayloadTypeField: svm.UptoPayloadTypeClaim,
	}), fixture.claimRequirements(1858), nil)
	settleErr := &x402.SettleError{}
	require.ErrorAs(t, err, &settleErr)
	assert.Equal(t, ErrDelegatedAuthStore, settleErr.ErrorReason)
	assert.Contains(t, settleErr.ErrorMessage, "store down")
	assert.Empty(t, signer.sentTransactions())
	assert.Empty(t, stub.commitmentsFor("getAccountInfo"))
}

func TestDelegatedSettleRejectsWhenResolveCallerIdentityIsUndefinedOrThrowing(t *testing.T) {
	tests := []struct {
		name     string
		resolver ResolveCallerIdentity
	}{
		{name: "undefined", resolver: func(DelegatedSettleContext) (string, error) { return "", nil }},
		{name: "throwing", resolver: func(DelegatedSettleContext) (string, error) { return "", errors.New("no creds") }},
	}
	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			d := newDelegatedFixture(t, test.resolver)

			_, err := d.scheme.Settle(context.Background(), d.depositPayload(), d.fixture.requirements, nil)
			assert.Equal(t, ErrDelegatedSettleUnauthenticated, settleErrorReason(t, err))
			assert.Empty(t, d.signer.sentTransactions())
			assert.Zero(t, d.stub.simulations())

			_, err = d.scheme.Settle(context.Background(), d.claimPayload(), d.fixture.claimRequirements(1858), nil)
			assert.Equal(t, ErrDelegatedSettleUnauthenticated, settleErrorReason(t, err))
			assert.Empty(t, d.signer.sentTransactions())
		})
	}
}

func TestDelegatedSettleRejectsClaimWhenAuthorizerSignerIsNotConfigured(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, nil)

	_, err := scheme.Settle(context.Background(), fixture.withPayload(map[string]interface{}{
		svm.UptoPayloadTypeField: svm.UptoPayloadTypeClaim,
	}), fixture.claimRequirements(1858), nil)
	assert.Equal(t, ErrAuthorizerNotConfigured, settleErrorReason(t, err))
}

func TestDelegatedSettleRejectsClaimWhoseAuthorizerIsNotThisFacilitator(t *testing.T) {
	signer := newMockSigner(t, 1)
	stub := newStubRPC(t)
	authorizerKey, err := solana.NewRandomPrivateKey()
	require.NoError(t, err)
	fixture := newPaymentFixture(t, signer)
	scheme := newScheme(signer, stub, &Config{
		AuthorizerSigner:      &testAuthorizerSigner{key: authorizerKey},
		ResolveCallerIdentity: identityResolver("svc-1"),
	})

	_, err = scheme.Settle(context.Background(), fixture.withPayload(map[string]interface{}{
		svm.UptoPayloadTypeField: svm.UptoPayloadTypeClaim,
	}), fixture.claimRequirements(1858), nil)
	assert.Equal(t, ErrAuthorizerAddressMismatch, settleErrorReason(t, err))
}
