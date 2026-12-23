package storage

import (
	"context"
	"encoding/hex"
	"fmt"
	"math/big"
	"strconv"
	"strings"
	"time"

	"github.com/ethereum/go-ethereum/crypto"

	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/types"
)

const (
	minPendingTtlMs = 5_000
	// MaxPendingTtlMs is the admission-lock ceiling: 10 minutes (600s).
	// PendingTtlMs clamps a verify lock to this. Idle refund uses the same
	// ceiling so a crashed refund does not hold the channel any longer.
	MaxPendingTtlMs int64 = 10 * 60 * 1000
)

// VoucherStoreMode says who owns the authoritative offchain voucher store.
type VoucherStoreMode string

const (
	VoucherStoreModeSelf        VoucherStoreMode = "self"
	VoucherStoreModeFacilitator VoucherStoreMode = "facilitator"
)

// CommitVoucherChargeInput is the charge increment, signed cap, voucher, and
// optional snapshot/map applied by CommitVoucherCharge.
type CommitVoucherChargeInput[T ChannelRecord[T]] struct {
	Increment           *big.Int
	SignedCap           *big.Int
	ExpectedCharged     *big.Int
	Voucher             batchsettlement.BatchSettlementVoucherFields
	Snapshot            T
	ResolveSnapshot     func(current T) T
	RecoverFromSnapshot *bool
	Now                 int64
	LocalVerify         bool
	// GuardBalance rejects a charge above the channel balance with CommitBalanceExceeded.
	// A snapshot older than the stored refundNonce is then ignored, so only set it when
	// snapshots always come from a full onchain read.
	GuardBalance bool
	Map          func(T) T
}

// CommitVoucherChargeStatus is the CAS outcome of CommitVoucherCharge.
type CommitVoucherChargeStatus string

const (
	CommitMissing           CommitVoucherChargeStatus = "missing"
	CommitCapExceeded       CommitVoucherChargeStatus = "cap_exceeded"
	CommitBalanceExceeded   CommitVoucherChargeStatus = "balance_exceeded"
	CommitWatermarkMismatch CommitVoucherChargeStatus = "watermark_mismatch"
	CommitCommitted         CommitVoucherChargeStatus = "committed"
	CommitConflict          CommitVoucherChargeStatus = "conflict"
)

// CommitVoucherChargeResult is the CAS outcome of CommitVoucherCharge.
// Current is the committed row on CommitCommitted, and the row whose watermark
// did not match on CommitWatermarkMismatch.
type CommitVoucherChargeResult[T ChannelRecord[T]] struct {
	Status   CommitVoucherChargeStatus
	Charged  string
	Previous *Channel
	Current  T
}

// IsFacilitatorManaged reports whether extra.voucherManager is "facilitator".
// An omitted voucherManager means "server".
func IsFacilitatorManaged(extra map[string]interface{}) bool {
	if extra == nil {
		return false
	}
	v, ok := extra["voucherManager"].(string)
	return ok && v == batchsettlement.VoucherManagerFacilitator
}

// AdvertisedVoucherManagers reads the voucher-management modes a facilitator advertises
// in its /supported kind extra. extra.voucherManager is an array there; omitting it means
// ["server"]. A malformed (non-array) value advertises nothing. Unknown values are dropped.
func AdvertisedVoucherManagers(extra map[string]interface{}) []string {
	advertised, present := extra["voucherManager"]
	if !present {
		return []string{batchsettlement.VoucherManagerServer}
	}
	var items []interface{}
	switch v := advertised.(type) {
	case []string:
		for _, s := range v {
			items = append(items, s)
		}
	case []interface{}:
		items = v
	default:
		return []string{}
	}
	managers := make([]string, 0, len(items))
	for _, item := range items {
		s, ok := item.(string)
		if ok && (s == batchsettlement.VoucherManagerServer || s == batchsettlement.VoucherManagerFacilitator) {
			managers = append(managers, s)
		}
	}
	return managers
}

// AdvertisesVoucherManager reports whether the facilitator's /supported kind extra
// advertises the given voucher-management mode.
func AdvertisesVoucherManager(extra map[string]interface{}, manager string) bool {
	for _, m := range AdvertisedVoucherManagers(extra) {
		if m == manager {
			return true
		}
	}
	return false
}

// VoucherStoreModeOf resolves VoucherStoreMode from payment requirements.
func VoucherStoreModeOf(requirements types.PaymentRequirements) VoucherStoreMode {
	if IsFacilitatorManaged(requirements.Extra) {
		return VoucherStoreModeFacilitator
	}
	return VoucherStoreModeSelf
}

// PendingTtlMs computes the bounded admission-lock TTL from the resource
// timeout. The result is clamped to 5s–600s. A zero or negative timeout
// is treated as zero before clamping.
func PendingTtlMs(maxTimeoutSeconds int) int64 {
	requestedMs := int64(maxTimeoutSeconds) * 1000
	if requestedMs < 0 {
		requestedMs = 0
	}
	if requestedMs < minPendingTtlMs {
		return minPendingTtlMs
	}
	if requestedMs > MaxPendingTtlMs {
		return MaxPendingTtlMs
	}
	return requestedMs
}

// DefaultOnchainStateTtlMs derives a freshness window from the channel
// withdraw delay: withdrawDelay/3, clamped between 30 seconds and 5 minutes.
func DefaultOnchainStateTtlMs(withdrawDelaySeconds int) int64 {
	if withdrawDelaySeconds < 0 {
		withdrawDelaySeconds = 0
	}
	ttl := int64(withdrawDelaySeconds) * 1000 / 3
	const minTtl = int64(30 * 1000)
	const maxTtl = int64(5 * 60 * 1000)
	if ttl < minTtl {
		return minTtl
	}
	if ttl > maxTtl {
		return maxTtl
	}
	return ttl
}

// AdmissionOwner binds a server-authored pendingId to the voucher it reserved.
//
// The lock store only holds one owner string, so the reservation key is this
// hash rather than the wire pendingId. A settle that echoes pendingId with a
// different voucher cannot present as the holder.
func AdmissionOwner(pendingId string, voucher batchsettlement.BatchSettlementVoucherFields) string {
	material := strings.ToLower(pendingId + "|" + voucher.ChannelId + "|" + voucher.MaxClaimableAmount + "|" + voucher.Signature)
	return "0x" + hex.EncodeToString(crypto.Keccak256([]byte(material)))
}

// ChannelStateExtra converts stored channel state into the public response snapshot.
func ChannelStateExtra(channel *Channel, chargedCumulativeAmount *string) batchsettlement.BatchSettlementChannelStateExtra {
	extra := batchsettlement.BatchSettlementChannelStateExtra{
		ChannelId:           channel.ChannelId,
		Balance:             channel.Balance,
		TotalClaimed:        channel.TotalClaimed,
		WithdrawRequestedAt: channel.WithdrawRequestedAt,
		RefundNonce:         strconv.Itoa(channel.RefundNonce),
	}
	if chargedCumulativeAmount != nil {
		extra.ChargedCumulativeAmount = *chargedCumulativeAmount
	}
	return extra
}

// PaymentResponseExtra builds payment-response extra. Self-managed paid
// responses are channelState, then chargedAmount. Facilitator-managed adds
// chargeCount after that. Refunds omit chargedAmount.
func PaymentResponseExtra(
	channelState batchsettlement.BatchSettlementChannelStateExtra,
	chargedAmount *string,
	chargeCount *int,
) batchsettlement.BatchSettlementPaymentResponseExtra {
	out := batchsettlement.BatchSettlementPaymentResponseExtra{
		ChannelState: &channelState,
		ChargeCount:  chargeCount,
	}
	if chargedAmount != nil {
		out.ChargedAmount = *chargedAmount
	}
	return out
}

// NextRequestTimestamp returns the LastRequestTimestamp for a write after prev: now, or
// prev+1 when the clock has not advanced past prev. A managed upfront commit returns the
// stamp as extra.commitStamp and the cancel rollback is bound to it, so a stamp must
// never repeat on a channel.
func NextRequestTimestamp(prev, now int64) int64 {
	if now > prev {
		return now
	}
	return prev + 1
}

// CommitVoucherCharge atomically increments chargedCumulativeAmount under the
// storage CAS.
//
// Any storage outcome other than status "updated" with a committed callback
// result (including status "conflict" from a contended compare-and-write)
// maps to status "conflict". Unchanged-row outcomes are returned as-is.
func CommitVoucherCharge[T ChannelRecord[T]](ctx context.Context, store ChannelStorage[T], channelId string, input CommitVoucherChargeInput[T]) (*CommitVoucherChargeResult[T], error) {
	now := input.Now
	if now == 0 {
		now = time.Now().UnixMilli()
	}
	var outcome *CommitVoucherChargeResult[T]

	updateResult, err := store.UpdateChannel(ctx, channelId, func(current T) T {
		recoverFromSnapshot := true
		if input.RecoverFromSnapshot != nil {
			recoverFromSnapshot = *input.RecoverFromSnapshot
		}
		resolved := input.Snapshot
		if input.ResolveSnapshot != nil {
			resolved = input.ResolveSnapshot(current)
		}
		base := current
		if isZeroRecord(base) && recoverFromSnapshot {
			base = resolved
		}
		if isZeroRecord(base) {
			outcome = &CommitVoucherChargeResult[T]{Status: CommitMissing}
			return current
		}

		charged, ok := new(big.Int).SetString(base.Base().ChargedCumulativeAmount, 10)
		if !ok || charged.Sign() < 0 {
			// Fail closed on a corrupt watermark: leave the row unchanged.
			// The CAS no-op maps to CommitConflict below.
			outcome = &CommitVoucherChargeResult[T]{Status: CommitConflict}
			return current
		}
		if input.ExpectedCharged != nil && charged.Cmp(input.ExpectedCharged) != 0 {
			outcome = &CommitVoucherChargeResult[T]{Status: CommitWatermarkMismatch, Charged: charged.String(), Current: base.Clone()}
			return current
		}
		increment := input.Increment
		if increment == nil {
			increment = new(big.Int)
		}
		signedCap := input.SignedCap
		if signedCap == nil {
			signedCap = new(big.Int)
		}
		newCharged := new(big.Int).Add(charged, increment)
		if newCharged.Cmp(signedCap) > 0 {
			outcome = &CommitVoucherChargeResult[T]{Status: CommitCapExceeded, Charged: newCharged.String()}
			return current
		}

		mirror := !input.LocalVerify && !isZeroRecord(resolved)
		if input.GuardBalance {
			mirror = mirror && !snapshotStale(resolved.Base(), base.Base())
			balance := base.Base().Balance
			if mirror {
				balance = resolved.Base().Balance
			}
			if cmp, ok := Uint256Cmp(newCharged.String(), balance); !ok || cmp > 0 {
				outcome = &CommitVoucherChargeResult[T]{Status: CommitBalanceExceeded, Charged: newCharged.String()}
				return current
			}
		}

		updated := base.Clone()
		ub := updated.Base()
		if mirror {
			snap := resolved.Base()
			ub.Balance = snap.Balance
			// Claimed and refund nonce only move forward. A non-stale onchain read
			// can clear WithdrawRequestedAt back to 0 (e.g. after finalizeWithdraw).
			ub.TotalClaimed = MaxUint256String(ub.TotalClaimed, snap.TotalClaimed)
			if !snapshotStale(snap, base.Base()) {
				ub.WithdrawRequestedAt = snap.WithdrawRequestedAt
			} else if snap.WithdrawRequestedAt > ub.WithdrawRequestedAt {
				ub.WithdrawRequestedAt = snap.WithdrawRequestedAt
			}
			if snap.RefundNonce > ub.RefundNonce {
				ub.RefundNonce = snap.RefundNonce
			}
			// The stamp is the read time of the escrow fields; zero is no observation.
			if snap.OnchainSyncedAt > ub.OnchainSyncedAt {
				ub.OnchainSyncedAt = snap.OnchainSyncedAt
			}
		}
		ub.ChargedCumulativeAmount = newCharged.String()
		ub.SignedMaxClaimable = input.Voucher.MaxClaimableAmount
		ub.Signature = input.Voucher.Signature
		ub.LastRequestTimestamp = NextRequestTimestamp(base.Base().LastRequestTimestamp, now)
		if input.Map != nil {
			updated = input.Map(updated)
		}
		outcome = &CommitVoucherChargeResult[T]{Status: CommitCommitted, Previous: base.Base().Clone(), Current: updated}
		return updated
	})
	if err != nil {
		return nil, err
	}
	if outcome != nil && (outcome.Status == CommitMissing || outcome.Status == CommitCapExceeded || outcome.Status == CommitBalanceExceeded || outcome.Status == CommitWatermarkMismatch) {
		return outcome, nil
	}
	if updateResult.Status != ChannelUpdated || outcome == nil || outcome.Status != CommitCommitted {
		return &CommitVoucherChargeResult[T]{Status: CommitConflict}, nil
	}
	return outcome, nil
}

// RevertVoucherChargeInput is the tail charge RevertVoucherCharge rolls back.
type RevertVoucherChargeInput[T ChannelRecord[T]] struct {
	// ExpectedCommitted is the committed cumulative (voucher maxClaimableAmount)
	// that must still be the stored watermark.
	ExpectedCommitted *big.Int
	// PreChargeWatermark is the watermark to restore: ExpectedCommitted minus the charge.
	PreChargeWatermark *big.Int
	// Signature must still match the stored voucher signature.
	Signature string
	Now       int64
	// Guard, when non-nil, rejects the revert with the returned reason (non-empty)
	// before any mutation occurs (e.g. an in-flight onchain claim on the channel).
	Guard func(T) RevertNotRevertibleReason
	// Map is applied after the charge fields are reverted (e.g. decrementing a charge count).
	Map func(T) T
}

// RevertNotRevertibleReason says why RevertVoucherCharge left an existing row unchanged.
type RevertNotRevertibleReason string

const (
	RevertReasonWatermarkMismatch RevertNotRevertibleReason = "watermark_mismatch"
	RevertReasonSignatureMismatch RevertNotRevertibleReason = "signature_mismatch"
	RevertReasonAlreadyClaimed    RevertNotRevertibleReason = "already_claimed"
	// RevertReasonCommitStampMismatch: the row was written after the commit the
	// rollback names.
	RevertReasonCommitStampMismatch RevertNotRevertibleReason = "commit_stamp_mismatch"
)

// RevertVoucherChargeResult is the CAS outcome of RevertVoucherCharge:
// RevertReverted, RevertMissing, RevertNotRevertible, or RevertConflict. Only
// RevertReverted changed storage.
type RevertVoucherChargeResult[T ChannelRecord[T]] interface {
	isRevertVoucherChargeResult()
}

// RevertReverted rolled the charge back. Previous is the row before the revert.
type RevertReverted[T ChannelRecord[T]] struct {
	Previous T
	Current  T
}

// RevertMissing means no channel row existed for the channelId.
type RevertMissing[T ChannelRecord[T]] struct{}

// RevertNotRevertible left an existing row unchanged. Current is a clone of the stored row.
type RevertNotRevertible[T ChannelRecord[T]] struct {
	Reason  RevertNotRevertibleReason
	Current T
}

// RevertConflict means the storage compare-and-write did not apply the revert.
type RevertConflict[T ChannelRecord[T]] struct{}

func (RevertReverted[T]) isRevertVoucherChargeResult()      {}
func (RevertMissing[T]) isRevertVoucherChargeResult()       {}
func (RevertNotRevertible[T]) isRevertVoucherChargeResult() {}
func (RevertConflict[T]) isRevertVoucherChargeResult()      {}

// RevertVoucherCharge atomically rolls back the tail voucher charge under the
// storage CAS.
//
// Tail-only and at-most-once: the stored watermark must still equal
// ExpectedCommitted, the stored signature must still be this voucher's, and
// onchain claims must not have passed PreChargeWatermark. Any guard failure
// leaves the row unchanged.
func RevertVoucherCharge[T ChannelRecord[T]](ctx context.Context, store ChannelStorage[T], channelId string, input RevertVoucherChargeInput[T]) (RevertVoucherChargeResult[T], error) {
	now := input.Now
	if now == 0 {
		now = time.Now().UnixMilli()
	}
	var outcome RevertVoucherChargeResult[T]

	updateResult, err := store.UpdateChannel(ctx, channelId, func(current T) T {
		if isZeroRecord(current) {
			outcome = RevertMissing[T]{}
			return current
		}
		stored := current.Base()
		if input.ExpectedCommitted == nil ||
			input.PreChargeWatermark == nil ||
			input.PreChargeWatermark.Sign() < 0 ||
			input.PreChargeWatermark.Cmp(input.ExpectedCommitted) >= 0 {
			outcome = RevertNotRevertible[T]{Reason: RevertReasonWatermarkMismatch, Current: current.Clone()}
			return current
		}
		charged, ok := new(big.Int).SetString(stored.ChargedCumulativeAmount, 10)
		if !ok || charged.Cmp(input.ExpectedCommitted) != 0 {
			outcome = RevertNotRevertible[T]{Reason: RevertReasonWatermarkMismatch, Current: current.Clone()}
			return current
		}
		if stored.Signature != input.Signature {
			outcome = RevertNotRevertible[T]{Reason: RevertReasonSignatureMismatch, Current: current.Clone()}
			return current
		}
		claimed, ok := new(big.Int).SetString(stored.TotalClaimed, 10)
		if !ok || claimed.Cmp(input.PreChargeWatermark) > 0 {
			outcome = RevertNotRevertible[T]{Reason: RevertReasonAlreadyClaimed, Current: current.Clone()}
			return current
		}
		if input.Guard != nil {
			if reason := input.Guard(current); reason != "" {
				outcome = RevertNotRevertible[T]{Reason: reason, Current: current.Clone()}
				return current
			}
		}

		updated := current.Clone()
		ub := updated.Base()
		ub.ChargedCumulativeAmount = input.PreChargeWatermark.String()
		ub.LastRequestTimestamp = NextRequestTimestamp(stored.LastRequestTimestamp, now)
		if input.Map != nil {
			updated = input.Map(updated)
		}
		outcome = RevertReverted[T]{Previous: current.Clone(), Current: updated}
		return updated
	})
	if err != nil {
		return nil, err
	}

	switch o := outcome.(type) {
	case RevertMissing[T], RevertNotRevertible[T]:
		return o, nil
	case RevertReverted[T]:
		if updateResult.Status != ChannelUpdated {
			return RevertConflict[T]{}, nil
		}
		return o, nil
	case nil:
		return RevertConflict[T]{}, nil
	default:
		panic(fmt.Sprintf("unhandled revert outcome: %T", outcome))
	}
}

func snapshotStale(snapshot, stored *Channel) bool {
	return snapshot.RefundNonce < stored.RefundNonce ||
		(snapshot.OnchainSyncedAt != 0 && stored.OnchainSyncedAt > snapshot.OnchainSyncedAt)
}

// MaxUint256String returns the greater decimal uint256.
// An unparseable operand leaves current in place.
func MaxUint256String(current, next string) string {
	cmp, ok := Uint256Cmp(current, next)
	if !ok || cmp >= 0 {
		return current
	}
	return next
}
