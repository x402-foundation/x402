package server

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/big"
	"strings"
	"sync"
	"time"

	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	batchsettlement "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/facilitator"
)

// ChannelManagerConfig wires the channel manager to its dependencies.
//
// Receiver and Token are required: the manager calls
// `settle(receiver, token)` directly, so storage may be empty when settle()
// fires, for example immediately after a flush.
type ChannelManagerConfig struct {
	Scheme      *BatchSettlementEvmScheme
	Facilitator x402.FacilitatorClient
	Receiver    string
	Token       string
	Network     x402.Network
}

// AutoSettlementContext is the policy context passed to caller-provided
// claim/settle/refund selectors.
type AutoSettlementContext struct {
	Now            int64
	LastClaimTime  int64
	LastSettleTime int64
	PendingSettle  bool
}

// ClaimChannelSelector picks the channel set the manager should consider for
// claiming on each pass. Returning a subset of `channels` is the supported way
// to express custom claim policy (e.g. only channels with non-trivial pending
// amounts). Channels with a pending timed withdrawal are always claimed, even
// when the selector drops them: their outstanding vouchers must land before the
// withdraw delay elapses or the delivered service goes unpaid.
type ClaimChannelSelector func(channels []*ChannelSession, ctx AutoSettlementContext) ([]*ChannelSession, error)

// ShouldSettleFunc decides whether a settle pass should fire for this tick.
// Return false to skip; the next interval will re-evaluate.
type ShouldSettleFunc func(ctx AutoSettlementContext) (bool, error)

// RefundChannelSelector picks idle channels for cooperative refund.
type RefundChannelSelector func(channels []*ChannelSession, ctx AutoSettlementContext) ([]*ChannelSession, error)

// ClaimOptions tunes a one-shot Claim call.
type ClaimOptions struct {
	// MaxClaimsPerBatch caps the number of vouchers per facilitator claim tx.
	// Defaults to 100.
	MaxClaimsPerBatch int
	// IdleSecs filters out channels that received a request within the last
	// `IdleSecs` seconds, except channels with a pending timed withdrawal.
	// Zero means "no idle filter".
	IdleSecs int
	// SelectClaimChannels narrows the channel set considered for claiming.
	SelectClaimChannels ClaimChannelSelector
}

// AutoSettlementConfig configures interval-driven auto claim/settle/refund.
//
// Each *IntervalSecs schedules an independent timer; passing zero leaves that
// job disabled. Selector callbacks let callers express custom claim/refund
// policy (e.g. claim only after a withdrawal trigger, refund only stale
// channels).
type AutoSettlementConfig struct {
	ClaimIntervalSecs    int
	SettleIntervalSecs   int
	RefundIntervalSecs   int
	MaxClaimsPerBatch    int
	SelectClaimChannels  ClaimChannelSelector
	ShouldSettle         ShouldSettleFunc
	SelectRefundChannels RefundChannelSelector
	OnClaim              func(ClaimResult)
	OnSettle             func(SettleResult)
	OnRefund             func(RefundResult)
	OnError              func(error)
}

// ClaimResult is one batch worth of claim submission.
type ClaimResult struct {
	Vouchers    int
	Transaction string
}

// SettleResult is one settle transaction.
type SettleResult struct {
	Transaction string
}

// RefundResult is one cooperative refund transaction (one channel).
//
// Each refunded channel returns one result.
type RefundResult struct {
	Channel     string
	Transaction string
}

type autoJob string

const (
	autoJobClaim  autoJob = "claim"
	autoJobSettle autoJob = "settle"
	autoJobRefund autoJob = "refund"
)

// autoJobPriority orders the queue: claim drains before settle drains before
// refund.
var autoJobPriority = []autoJob{autoJobClaim, autoJobSettle, autoJobRefund}

// BatchSettlementChannelManager handles auto-settlement of batched payment channels.
// Provides one-shot operations (Claim, Settle, ClaimAndSettle, Refund,
// RefundIdleChannels) and an interval runner via Start/Stop.
type BatchSettlementChannelManager struct {
	scheme      *BatchSettlementEvmScheme
	facilitator x402.FacilitatorClient
	receiver    string
	token       string
	network     x402.Network

	mu               sync.Mutex
	timers           map[autoJob]*time.Ticker
	stopCh           chan struct{}
	wg               sync.WaitGroup
	autoSettleConfig AutoSettlementConfig
	running          bool
	lastClaimTime    int64
	lastSettleTime   int64
	pendingSettle    bool
	pendingJobs      map[autoJob]struct{}
	pendingJobsCh    chan struct{}
	quarantined      map[string]claimQuarantine
}

// NewBatchSettlementChannelManager creates a new channel manager.
func NewBatchSettlementChannelManager(config ChannelManagerConfig) *BatchSettlementChannelManager {
	return &BatchSettlementChannelManager{
		scheme:      config.Scheme,
		facilitator: config.Facilitator,
		receiver:    config.Receiver,
		token:       config.Token,
		network:     config.Network,
	}
}

// channelIsHeld returns whether a live admission lock is held. Lock-store I/O
// is treated as not held; implementation/parse errors fail closed.
func channelIsHeld(ctx context.Context, lock ChannelLockStorage, channelId string) (bool, error) {
	held, err := lock.IsHeld(ctx, channelId, "")
	if impl := RethrowLockImplementationError(err); impl != nil {
		return false, impl
	}
	if err != nil {
		return false, nil //nolint:nilerr // lock I/O failure → treat as not held
	}
	return held, nil
}

// formatFacilitatorFailure renders a SettleResponse error consistently across
// claim/settle/refund operations.
func formatFacilitatorFailure(operation string, resp *x402.SettleResponse) string {
	if resp == nil {
		return fmt.Sprintf("%s failed: nil response", operation)
	}
	reason := resp.ErrorReason
	if reason == "" {
		reason = "unknown"
	}
	return fmt.Sprintf("%s failed: %s — %s", operation, reason, resp.ErrorMessage)
}

// ----- One-shot operations ---------------------------------------------------

// GetClaimableVouchersOpts filters claimable vouchers by idle time.
type GetClaimableVouchersOpts struct {
	IdleSecs int
}

// GetClaimableVouchers returns voucher claims of this manager's network ready
// for onchain settlement. Skips entries whose `chargedCumulativeAmount` does not exceed `totalClaimed`.
func (m *BatchSettlementChannelManager) GetClaimableVouchers(opts *GetClaimableVouchersOpts) ([]batchsettlement.BatchSettlementVoucherClaim, error) {
	filter := ChannelQuery{Kind: QueryKindClaimable}
	idleSecs := 0
	if opts != nil {
		idleSecs = opts.IdleSecs
	}
	if idleSecs > 0 {
		idleAt := time.Now().UnixMilli() - int64(idleSecs)*1000
		filter.IdleAtOrBefore = &idleAt
	}
	page, err := QueryChannels(context.Background(), m.scheme.GetStorage(), filter, nil)
	if err != nil {
		return nil, err
	}
	return m.collectClaimsFromChannels(page.Items, idleSecs), nil
}

// GetWithdrawalPendingSessions returns this network's sessions that have a pending
// payer-initiated withdrawal (withdrawRequestedAt > 0).
func (m *BatchSettlementChannelManager) GetWithdrawalPendingSessions() ([]*ChannelSession, error) {
	page, err := QueryChannels(context.Background(), m.scheme.GetStorage(), ChannelQuery{Kind: QueryKindWithdrawPending}, nil)
	if err != nil {
		return nil, err
	}
	return m.filterInNetwork(page.Items), nil
}

// Claim collects this network's claimable vouchers and submits them in batches.
// A failed batch does not stop later batches: the results of the successful
// batches are returned together with the joined batch errors.
func (m *BatchSettlementChannelManager) Claim(ctx context.Context, opts *ClaimOptions) ([]ClaimResult, error) {
	resolved := normalizeClaimOptions(opts)
	channels, err := m.selectClaimTargets(ctx, resolved.SelectClaimChannels)
	if err != nil {
		return nil, err
	}
	return m.claimFromChannels(ctx, channels, resolved.MaxClaimsPerBatch, resolved.IdleSecs)
}

// Settle transfers claimed funds to the receiver via a `settle(receiver, token)` call.
func (m *BatchSettlementChannelManager) Settle(ctx context.Context) (*SettleResult, error) {
	payload := m.buildSettlePaymentPayloadMap()
	resp, err := m.facilitatorSettle(ctx, payload, "")
	if err != nil {
		return nil, err
	}
	if !resp.Success {
		return nil, fmt.Errorf("%s", formatFacilitatorFailure("Settle", resp))
	}
	m.mu.Lock()
	m.pendingSettle = false
	m.mu.Unlock()
	return &SettleResult{Transaction: resp.Transaction}, nil
}

// ClaimAndSettle claims any eligible vouchers, then settles when at least one
// claim batch succeeded. A partial claim failure does not skip the settle for
// the claims that landed; the returned error joins the claim and settle errors.
func (m *BatchSettlementChannelManager) ClaimAndSettle(ctx context.Context, opts *ClaimOptions) ([]ClaimResult, *SettleResult, error) {
	claims, claimErr := m.Claim(ctx, opts)
	if len(claims) == 0 {
		return claims, nil, claimErr
	}
	settle, settleErr := m.Settle(ctx)
	return claims, settle, errors.Join(claimErr, settleErr)
}

// Refund refunds the listed channels of this manager's network. Channels with a
// live admission lock are skipped. Pass an empty slice to refund every stored
// channel of this network.
func (m *BatchSettlementChannelManager) Refund(ctx context.Context, channelIds []string) ([]RefundResult, error) {
	if err := m.assertRefundAllowed(); err != nil {
		return nil, err
	}
	var targets []*ChannelSession
	if len(channelIds) == 0 {
		page, err := QueryChannels(ctx, m.scheme.GetStorage(), ChannelQuery{Kind: QueryKindIdleRefundable}, nil)
		if err != nil {
			return nil, err
		}
		targets = page.Items
	} else {
		channels, err := m.scheme.GetStorage().List(ctx)
		if err != nil {
			return nil, err
		}
		want := make(map[string]struct{}, len(channelIds))
		for _, id := range channelIds {
			want[strings.ToLower(id)] = struct{}{}
		}
		for _, c := range channels {
			if _, ok := want[strings.ToLower(c.ChannelId)]; ok {
				targets = append(targets, c)
			}
		}
	}
	targets = m.filterInNetwork(targets)
	live := make([]*ChannelSession, 0, len(targets))
	lock := m.scheme.GetLockStorage()
	for _, c := range targets {
		held, holdErr := channelIsHeld(ctx, lock, c.ChannelId)
		if holdErr != nil {
			return nil, holdErr
		}
		if !held {
			live = append(live, c)
		}
	}
	if len(live) == 0 {
		return nil, nil
	}
	return m.refundChannels(ctx, live)
}

// RefundIdleChannels cooperatively refunds channels that have been idle for at
// least `idleSecs` seconds and still hold a non-zero balance.
func (m *BatchSettlementChannelManager) RefundIdleChannels(ctx context.Context, idleSecs int) ([]RefundResult, error) {
	if err := m.assertRefundAllowed(); err != nil {
		return nil, err
	}
	idle, idleErr := m.getIdleChannelsForRefund(ctx, idleSecs)
	if idleErr != nil {
		return nil, idleErr
	}
	if len(idle) == 0 {
		return nil, nil
	}
	return m.refundChannels(ctx, idle)
}

// ----- Auto-settlement loop --------------------------------------------------

// Start begins auto-settlement with the given configuration. Each non-zero
// *IntervalSecs schedules an independent timer; jobs are queued and drained in
// {claim, settle, refund} priority.
func (m *BatchSettlementChannelManager) Start(config AutoSettlementConfig) {
	m.mu.Lock()
	if m.running {
		m.mu.Unlock()
		return
	}
	now := time.Now().UnixMilli()
	m.lastClaimTime = now
	m.lastSettleTime = now
	m.running = true
	m.autoSettleConfig = config
	m.timers = make(map[autoJob]*time.Ticker)
	m.stopCh = make(chan struct{})
	m.pendingJobs = make(map[autoJob]struct{})
	m.pendingJobsCh = make(chan struct{}, 1)
	m.mu.Unlock()

	m.startAutoTimer(autoJobClaim, config.ClaimIntervalSecs)
	m.startAutoTimer(autoJobSettle, config.SettleIntervalSecs)
	if !m.scheme.IsFacilitatorManagedVoucherStore(m.network) {
		m.startAutoTimer(autoJobRefund, config.RefundIntervalSecs)
	}

	m.wg.Add(1)
	go m.drainLoop()
}

// Stop halts auto-settlement. When opts.Flush is true, runs a final
// ClaimAndSettle before returning.
type StopOptions struct {
	Flush bool
}

func (m *BatchSettlementChannelManager) Stop(ctx context.Context, opts *StopOptions) error {
	m.mu.Lock()
	if !m.running {
		m.mu.Unlock()
		return nil
	}
	m.running = false
	for _, t := range m.timers {
		t.Stop()
	}
	m.timers = nil
	m.pendingJobs = nil
	close(m.stopCh)
	m.mu.Unlock()

	m.wg.Wait()

	if opts != nil && opts.Flush {
		_, _, err := m.ClaimAndSettle(ctx, &ClaimOptions{
			MaxClaimsPerBatch:   m.autoSettleConfig.MaxClaimsPerBatch,
			SelectClaimChannels: m.autoSettleConfig.SelectClaimChannels,
		})
		return err
	}
	return nil
}

func (m *BatchSettlementChannelManager) startAutoTimer(job autoJob, intervalSecs int) {
	if intervalSecs <= 0 {
		return
	}
	ticker := time.NewTicker(time.Duration(intervalSecs) * time.Second)
	m.mu.Lock()
	m.timers[job] = ticker
	m.mu.Unlock()

	m.wg.Add(1)
	go func() {
		defer m.wg.Done()
		for {
			select {
			case <-ticker.C:
				m.enqueueJob(job)
			case <-m.stopCh:
				return
			}
		}
	}()
}

func (m *BatchSettlementChannelManager) enqueueJob(job autoJob) {
	m.mu.Lock()
	if !m.running {
		m.mu.Unlock()
		return
	}
	if m.pendingJobs == nil {
		m.pendingJobs = make(map[autoJob]struct{})
	}
	m.pendingJobs[job] = struct{}{}
	m.mu.Unlock()

	select {
	case m.pendingJobsCh <- struct{}{}:
	default:
		// drain loop already has a wakeup pending
	}
}

func (m *BatchSettlementChannelManager) drainLoop() {
	defer m.wg.Done()
	for {
		select {
		case <-m.stopCh:
			return
		case <-m.pendingJobsCh:
			for {
				job, ok := m.popNextPendingJob()
				if !ok {
					break
				}
				m.runAutoJob(job)
			}
		}
	}
}

func (m *BatchSettlementChannelManager) popNextPendingJob() (autoJob, bool) {
	m.mu.Lock()
	defer m.mu.Unlock()
	if !m.running || len(m.pendingJobs) == 0 {
		return "", false
	}
	for _, j := range autoJobPriority {
		if _, ok := m.pendingJobs[j]; ok {
			delete(m.pendingJobs, j)
			return j, true
		}
	}
	return "", false
}

func (m *BatchSettlementChannelManager) runAutoJob(job autoJob) {
	ctx := context.Background()
	switch job {
	case autoJobClaim:
		m.runClaimJob(ctx)
	case autoJobSettle:
		m.runSettleJob(ctx)
	case autoJobRefund:
		m.runRefundJob(ctx)
	}
}

func (m *BatchSettlementChannelManager) runClaimJob(ctx context.Context) {
	cfg := m.snapshotAutoSettlementConfig()
	results, err := m.Claim(ctx, &ClaimOptions{
		MaxClaimsPerBatch:   cfg.MaxClaimsPerBatch,
		SelectClaimChannels: cfg.SelectClaimChannels,
	})
	if err != nil && cfg.OnError != nil {
		cfg.OnError(fmt.Errorf("auto-claim: %w", err))
	}
	if err != nil && len(results) == 0 {
		return
	}
	m.mu.Lock()
	m.lastClaimTime = time.Now().UnixMilli()
	m.mu.Unlock()
	for _, r := range results {
		if cfg.OnClaim != nil {
			cfg.OnClaim(r)
		}
	}
}

func (m *BatchSettlementChannelManager) runSettleJob(ctx context.Context) {
	cfg := m.snapshotAutoSettlementConfig()
	autoCtx := m.buildAutoSettlementContext(time.Now().UnixMilli())
	if !autoCtx.PendingSettle {
		return
	}
	if cfg.ShouldSettle != nil {
		ok, err := cfg.ShouldSettle(autoCtx)
		if err != nil {
			if cfg.OnError != nil {
				cfg.OnError(fmt.Errorf("auto-settle shouldSettle: %w", err))
			}
			return
		}
		if !ok {
			return
		}
	}
	result, err := m.Settle(ctx)
	if err != nil {
		if cfg.OnError != nil {
			cfg.OnError(fmt.Errorf("auto-settle: %w", err))
		}
		return
	}
	m.mu.Lock()
	m.lastSettleTime = time.Now().UnixMilli()
	m.mu.Unlock()
	if result != nil && cfg.OnSettle != nil {
		cfg.OnSettle(*result)
	}
}

func (m *BatchSettlementChannelManager) runRefundJob(ctx context.Context) {
	if m.scheme.IsFacilitatorManagedVoucherStore(m.network) {
		return
	}
	cfg := m.snapshotAutoSettlementConfig()
	if cfg.SelectRefundChannels == nil {
		return
	}
	channels, err := m.scheme.storage.List(ctx)
	if err != nil {
		if cfg.OnError != nil {
			cfg.OnError(fmt.Errorf("auto-refund list: %w", err))
		}
		return
	}
	autoCtx := m.buildAutoSettlementContext(time.Now().UnixMilli())
	targets, err := cfg.SelectRefundChannels(m.filterInNetwork(channels), autoCtx)
	if err != nil {
		if cfg.OnError != nil {
			cfg.OnError(fmt.Errorf("auto-refund select: %w", err))
		}
		return
	}
	results, err := m.refundChannels(ctx, m.filterInNetwork(targets))
	if err != nil {
		if cfg.OnError != nil {
			cfg.OnError(fmt.Errorf("auto-refund: %w", err))
		}
		return
	}
	for _, r := range results {
		if cfg.OnRefund != nil {
			cfg.OnRefund(r)
		}
	}
}

func (m *BatchSettlementChannelManager) snapshotAutoSettlementConfig() AutoSettlementConfig {
	m.mu.Lock()
	defer m.mu.Unlock()
	return m.autoSettleConfig
}

func (m *BatchSettlementChannelManager) buildAutoSettlementContext(nowMs int64) AutoSettlementContext {
	m.mu.Lock()
	defer m.mu.Unlock()
	return AutoSettlementContext{
		Now:            nowMs,
		LastClaimTime:  m.lastClaimTime,
		LastSettleTime: m.lastSettleTime,
		PendingSettle:  m.pendingSettle,
	}
}

// ----- internals --------------------------------------------------------------

type resolvedClaimOptions struct {
	MaxClaimsPerBatch   int
	IdleSecs            int
	SelectClaimChannels ClaimChannelSelector
}

func normalizeClaimOptions(opts *ClaimOptions) resolvedClaimOptions {
	out := resolvedClaimOptions{MaxClaimsPerBatch: 100}
	if opts != nil {
		if opts.MaxClaimsPerBatch > 0 {
			out.MaxClaimsPerBatch = opts.MaxClaimsPerBatch
		}
		out.IdleSecs = opts.IdleSecs
		out.SelectClaimChannels = opts.SelectClaimChannels
	}
	return out
}

func (m *BatchSettlementChannelManager) selectClaimTargets(ctx context.Context, selector ClaimChannelSelector) ([]*ChannelSession, error) {
	listed, err := m.scheme.storage.List(ctx)
	if err != nil {
		return nil, err
	}
	// Foreign channels must not reach the selector, or a bounded selector can fill up with them.
	channels := m.filterInNetwork(listed)
	if selector == nil {
		return channels, nil
	}
	autoCtx := m.buildAutoSettlementContext(time.Now().UnixMilli())
	out, err := selector(channels, autoCtx)
	if err != nil {
		return nil, fmt.Errorf("selectClaimChannels: %w", err)
	}
	selected := make(map[string]struct{}, len(out))
	for _, c := range out {
		if c != nil {
			selected[strings.ToLower(c.ChannelId)] = struct{}{}
		}
	}
	withdrawPending := make([]*ChannelSession, 0)
	for _, c := range channels {
		if _, ok := selected[strings.ToLower(c.ChannelId)]; ok || c.WithdrawRequestedAt <= 0 {
			continue
		}
		withdrawPending = append(withdrawPending, c)
	}
	return append(withdrawPending, out...), nil
}

// inNetwork reports whether a session is bound to this manager's network.
// The persisted Network decides when present; rows written without one fall
// back to the channel-id binding, which commits the network via the EIP-712
// domain chain id.
func (m *BatchSettlementChannelManager) inNetwork(c *ChannelSession) bool {
	if c == nil {
		return false
	}
	if c.Network != "" {
		return strings.EqualFold(c.Network, string(m.network))
	}
	return batchsettlement.ChannelIdBindingError(c.ChannelConfig, c.ChannelId, string(m.network)) == ""
}

// filterInNetwork keeps the sessions bound to this manager's network. It runs
// in memory after the storage query because a `ChannelQuery.Network` filter
// would hide legacy rows that carry no Network.
func (m *BatchSettlementChannelManager) filterInNetwork(channels []*ChannelSession) []*ChannelSession {
	out := make([]*ChannelSession, 0, len(channels))
	for _, c := range channels {
		if m.inNetwork(c) {
			out = append(out, c)
		}
	}
	return out
}

func (m *BatchSettlementChannelManager) collectClaimsFromChannels(channels []*ChannelSession, idleSecs int) []batchsettlement.BatchSettlementVoucherClaim {
	opts := &SelectClaimableOptions{Now: time.Now().UnixMilli(), CapAtBalance: true}
	if idleSecs > 0 {
		opts.IdleSecs = &idleSecs
	}
	return SelectClaimableVouchers(m.filterInNetwork(channels), opts)
}

// claimableAfterQuarantine drops channels currently quarantined from claim runs.
func (m *BatchSettlementChannelManager) claimableAfterQuarantine(channels []*ChannelSession) []*ChannelSession {
	out := make([]*ChannelSession, 0, len(channels))
	for _, c := range channels {
		if c == nil || !m.isQuarantined(c) {
			out = append(out, c)
		}
	}
	return out
}

// claimFromChannels submits claim batches independently. A failed batch leaves
// its sessions unclaimed for the next pass and does not block later batches;
// the returned results cover the batches that succeeded.
func (m *BatchSettlementChannelManager) claimFromChannels(
	ctx context.Context,
	channels []*ChannelSession,
	maxClaimsPerBatch int,
	idleSecs int,
) ([]ClaimResult, error) {
	runStartedAt := time.Now().UnixMilli()
	targets := m.claimableAfterQuarantine(channels)
	all := m.collectClaimsFromChannels(targets, idleSecs)
	if len(all) == 0 {
		return nil, nil
	}
	capped := m.balanceCappedChannelIds(targets)
	results := make([]ClaimResult, 0)
	var batchErrors []error
	for i := 0; i < len(all); i += maxClaimsPerBatch {
		end := i + maxClaimsPerBatch
		if end > len(all) {
			end = len(all)
		}
		m.claimBisecting(ctx, all[i:end], &results, &batchErrors, false)
		if ctx.Err() != nil {
			break
		}
	}
	if ctx.Err() == nil {
		m.probeCappedChannels(ctx, capped, runStartedAt, maxClaimsPerBatch, &results, &batchErrors)
	}
	if len(results) > 0 {
		m.mu.Lock()
		m.pendingSettle = true
		m.mu.Unlock()
	}
	return results, errors.Join(batchErrors...)
}

// balanceCappedChannelIds returns the ids of channels whose claim is capped at the stored
// balance because it is below the charged amount.
func (m *BatchSettlementChannelManager) balanceCappedChannelIds(channels []*ChannelSession) []string {
	var ids []string
	for _, c := range m.filterInNetwork(channels) {
		claimed := bigOrZero(c.TotalClaimed)
		balance := bigOrZero(c.Balance)
		if claimed.Cmp(balance) < 0 && balance.Cmp(bigOrZero(c.ChargedCumulativeAmount)) < 0 {
			ids = append(ids, c.ChannelId)
		}
	}
	return ids
}

// probeCappedChannels re-checks rows whose claim was capped at a cached balance. A capped claim
// that succeeds leaves the row with balance == totalClaimed, which claim selection skips, even
// if the onchain balance rose since the snapshot (for example after a top-up this process never
// saw). Each such row gets one uncapped claim, submitted in batches. If the contract rejects it,
// the failure is expected and only resyncs the row from chain, so the row stays skipped until
// its balance changes. A rejected probe is not reported as a claim error.
func (m *BatchSettlementChannelManager) probeCappedChannels(
	ctx context.Context,
	channelIds []string,
	runStartedAt int64,
	maxClaimsPerBatch int,
	results *[]ClaimResult,
	batchErrors *[]error,
) {
	var probes []batchsettlement.BatchSettlementVoucherClaim
	for _, channelId := range channelIds {
		row, err := m.scheme.GetStorage().Get(ctx, channelId)
		if err != nil {
			*batchErrors = append(*batchErrors, err)
			continue
		}
		if row == nil || row.OnchainSyncedAt > runStartedAt {
			continue
		}
		claimed := bigOrZero(row.TotalClaimed)
		if bigOrZero(row.ChargedCumulativeAmount).Cmp(claimed) <= 0 || bigOrZero(row.Balance).Cmp(claimed) > 0 {
			continue
		}
		probes = append(probes, SelectClaimableVouchers([]*ChannelSession{row}, &SelectClaimableOptions{Now: time.Now().UnixMilli()})...)
	}
	for i := 0; i < len(probes); i += maxClaimsPerBatch {
		end := i + maxClaimsPerBatch
		if end > len(probes) {
			end = len(probes)
		}
		m.claimBisecting(ctx, probes[i:end], results, batchErrors, true)
		if ctx.Err() != nil {
			return
		}
	}
}

// claimBisecting submits a batch and splits it when simulation fails. With probe set, a single
// claim rejected at simulation only resyncs its row: it is neither reported nor retried, because
// the claim was a speculative uncapped attempt.
func (m *BatchSettlementChannelManager) claimBisecting(
	ctx context.Context,
	batch []batchsettlement.BatchSettlementVoucherClaim,
	results *[]ClaimResult,
	batchErrors *[]error,
	probe bool,
) {
	claimStartedAt := time.Now().UnixMilli()
	res, err := m.submitClaim(ctx, batch)
	if err == nil {
		*results = append(*results, *res)
		if err := m.updateClaimedSessions(ctx, batch); err != nil {
			log.Printf("[batched] post-claim storage update failed: %v", err)
		}
		return
	}
	var rejected *claimRejectedError
	if ctx.Err() != nil || !errors.As(err, &rejected) || rejected.response.ErrorReason != facilitator.ErrClaimSimulationFailed {
		*batchErrors = append(*batchErrors, err)
		return
	}
	if len(batch) > 1 {
		mid := len(batch) / 2
		m.claimBisecting(ctx, batch[:mid], results, batchErrors, probe)
		if ctx.Err() != nil {
			return
		}
		m.claimBisecting(ctx, batch[mid:], results, batchErrors, probe)
		return
	}
	if probe {
		if _, _, syncErr := m.syncUnclaimableChannel(ctx, batch[0], rejected.response, claimStartedAt); syncErr != nil {
			*batchErrors = append(*batchErrors, syncErr)
		}
		return
	}
	*batchErrors = append(*batchErrors, err)
	synced, unavailable, syncErr := m.syncUnclaimableChannel(ctx, batch[0], rejected.response, claimStartedAt)
	if syncErr != nil {
		*batchErrors = append(*batchErrors, syncErr)
	}
	if unavailable {
		m.quarantineChannel(ctx, batch[0])
		return
	}
	if synced != nil {
		m.retryCappedClaim(ctx, synced, results, batchErrors)
	}
}

// retryCappedClaim submits the part of a resynced row that is still claimable
// after its claim failed simulation, capped at the onchain balance. It runs
// once per failed claim and is not resynced or retried again if it fails.
func (m *BatchSettlementChannelManager) retryCappedClaim(
	ctx context.Context,
	channel *ChannelSession,
	results *[]ClaimResult,
	batchErrors *[]error,
) {
	claims := m.collectClaimsFromChannels([]*ChannelSession{channel}, 0)
	if len(claims) == 0 {
		return
	}
	res, err := m.submitClaim(ctx, claims)
	if err != nil {
		*batchErrors = append(*batchErrors, err)
		return
	}
	*results = append(*results, *res)
	if err := m.updateClaimedSessions(ctx, claims); err != nil {
		log.Printf("[batched] post-claim storage update failed: %v", err)
	}
}

// syncUnclaimableChannel writes the onchain state returned with a failed
// single-claim simulation onto the stored row. It returns the resynced row, or
// unavailable=true when the response carried no usable state to resync from.
func (m *BatchSettlementChannelManager) syncUnclaimableChannel(
	ctx context.Context,
	claim batchsettlement.BatchSettlementVoucherClaim,
	resp *x402.SettleResponse,
	claimStartedAt int64,
) (synced *ChannelSession, unavailable bool, err error) {
	state, err := parseSettleChannelState(resp.Extra)
	if err != nil || state == nil || !state.balanceSet || !state.claimedSet {
		return nil, true, err
	}
	channelId, err := batchsettlement.ComputeChannelId(claim.Voucher.Channel, string(m.network))
	if err != nil {
		return nil, false, err
	}
	applied := false
	result, err := m.scheme.GetStorage().UpdateChannel(ctx, channelId, func(current *ChannelSession) *ChannelSession {
		applied = false
		if current == nil {
			return current
		}
		if (state.nonceSet && state.refundNonce.Cmp(big.NewInt(int64(current.RefundNonce))) < 0) ||
			current.OnchainSyncedAt > claimStartedAt {
			return current
		}
		next := current.Clone()
		applySettleChannelState(next, state, true)
		next.OnchainSyncedAt = claimStartedAt
		applied = true
		return next
	})
	if err != nil {
		return nil, false, err
	}
	if applied && result != nil && result.Status == ChannelUpdated {
		synced = result.Channel
	}
	return synced, false, nil
}

// quarantineChannel skips a channel in claim runs for a while after its claim
// failed with no onchain state to resync from. The entry lapses on expiry or
// when the row changes. Rows with a pending withdrawal are never quarantined.
func (m *BatchSettlementChannelManager) quarantineChannel(ctx context.Context, claim batchsettlement.BatchSettlementVoucherClaim) {
	channelId, err := batchsettlement.ComputeChannelId(claim.Voucher.Channel, string(m.network))
	if err != nil {
		return
	}
	row, err := m.scheme.GetStorage().Get(ctx, channelId)
	if err != nil || row == nil || row.WithdrawRequestedAt != 0 {
		return
	}
	m.mu.Lock()
	defer m.mu.Unlock()
	if m.quarantined == nil {
		m.quarantined = make(map[string]claimQuarantine)
	}
	m.quarantined[strings.ToLower(channelId)] = claimQuarantine{
		until:                   time.Now().Add(claimQuarantineDuration),
		chargedCumulativeAmount: row.ChargedCumulativeAmount,
		onchainSyncedAt:         row.OnchainSyncedAt,
	}
}

// isQuarantined reports whether claim runs skip the channel, clearing lapsed
// or outdated entries.
func (m *BatchSettlementChannelManager) isQuarantined(c *ChannelSession) bool {
	m.mu.Lock()
	defer m.mu.Unlock()
	key := strings.ToLower(c.ChannelId)
	entry, ok := m.quarantined[key]
	if !ok {
		return false
	}
	if !time.Now().Before(entry.until) ||
		c.WithdrawRequestedAt != 0 ||
		c.ChargedCumulativeAmount != entry.chargedCumulativeAmount ||
		c.OnchainSyncedAt != entry.onchainSyncedAt {
		delete(m.quarantined, key)
		return false
	}
	return true
}

// claimQuarantineDuration is how long a row is skipped after its claim failed
// with no onchain state to resync from.
const claimQuarantineDuration = 5 * time.Minute

type claimQuarantine struct {
	until                   time.Time
	chargedCumulativeAmount string
	onchainSyncedAt         int64
}

type claimRejectedError struct {
	response *x402.SettleResponse
}

func (e *claimRejectedError) Error() string { return formatFacilitatorFailure("Claim", e.response) }

// submitClaim sends a single claim batch to the facilitator.
func (m *BatchSettlementChannelManager) submitClaim(ctx context.Context, claims []batchsettlement.BatchSettlementVoucherClaim) (*ClaimResult, error) {
	claim := &batchsettlement.BatchSettlementClaimPayload{Type: "claim", Claims: claims}
	if m.scheme.receiverAuthorizerSigner != nil {
		sig, err := m.scheme.SignClaimBatch(ctx, claims, string(m.network))
		if err != nil {
			return nil, fmt.Errorf("sign claim batch: %w", err)
		}
		claim.ClaimAuthorizerSignature = evm.BytesToHex(sig)
	}
	resp, err := m.facilitatorSettle(ctx, claim.ToMap(), "")
	if err != nil {
		var settleErr *x402.SettleError
		if errors.As(err, &settleErr) && settleErr.ErrorReason != "" {
			return nil, &claimRejectedError{
				response: &x402.SettleResponse{
					Success:      false,
					ErrorReason:  settleErr.ErrorReason,
					ErrorMessage: settleErr.ErrorMessage,
					Payer:        settleErr.Payer,
					Transaction:  settleErr.Transaction,
					Network:      settleErr.Network,
					Extra:        settleErr.Extra,
				},
			}
		}
		return nil, err
	}
	if !resp.Success {
		return nil, &claimRejectedError{response: resp}
	}
	return &ClaimResult{Vouchers: len(claims), Transaction: resp.Transaction}, nil
}

// refundChannels refunds each eligible channel independently and returns one
// RefundResult per successful refund.
func (m *BatchSettlementChannelManager) refundChannels(ctx context.Context, channels []*ChannelSession) ([]RefundResult, error) {
	results := make([]RefundResult, 0, len(channels))
	lock := m.scheme.GetLockStorage()
	for _, c := range channels {
		held, holdErr := channelIsHeld(ctx, lock, c.ChannelId)
		if holdErr != nil {
			return results, holdErr
		}
		if held {
			continue
		}
		res, err := m.refundChannel(ctx, c)
		if err != nil {
			return results, err
		}
		if res != nil {
			results = append(results, *res)
		}
	}
	return results, nil
}

func (m *BatchSettlementChannelManager) refundChannel(ctx context.Context, target *ChannelSession) (*RefundResult, error) {
	normalizedId, err := batchsettlement.NormalizeChannelId(target.ChannelId)
	if err != nil {
		return nil, err
	}

	balance, _ := new(big.Int).SetString(target.Balance, 10)
	charged, _ := new(big.Int).SetString(target.ChargedCumulativeAmount, 10)
	if balance == nil || charged == nil {
		return nil, nil
	}
	refundAmount := new(big.Int).Sub(balance, charged)
	if refundAmount.Sign() <= 0 {
		return nil, nil
	}

	// Build the outstanding voucher claim that must be settled before the
	// refund can move the unclaimed balance.
	var claims []batchsettlement.BatchSettlementVoucherClaim
	totalClaimedBig, _ := new(big.Int).SetString(target.TotalClaimed, 10)
	if charged != nil && totalClaimedBig != nil && charged.Cmp(totalClaimedBig) > 0 {
		claims = []batchsettlement.BatchSettlementVoucherClaim{{
			Voucher: struct {
				Channel            batchsettlement.ChannelConfig `json:"channel"`
				MaxClaimableAmount string                        `json:"maxClaimableAmount"`
			}{
				Channel:            target.ChannelConfig,
				MaxClaimableAmount: target.SignedMaxClaimable,
			},
			Signature:    target.Signature,
			TotalClaimed: target.ChargedCumulativeAmount,
		}}
	}

	nonce := fmt.Sprintf("%d", target.RefundNonce)
	refund := &batchsettlement.BatchSettlementEnrichedRefundPayload{
		Type:          "refund",
		ChannelConfig: target.ChannelConfig,
		Voucher: batchsettlement.BatchSettlementVoucherFields{
			ChannelId:          normalizedId,
			MaxClaimableAmount: target.SignedMaxClaimable,
			Signature:          target.Signature,
		},
		Amount:      refundAmount.String(),
		RefundNonce: nonce,
		Claims:      claims,
	}

	if m.scheme.receiverAuthorizerSigner != nil {
		authSig, err := m.scheme.SignRefund(ctx, normalizedId, refundAmount.String(), nonce, string(m.network))
		if err != nil {
			return nil, fmt.Errorf("sign refund for %s: %w", normalizedId, err)
		}
		refund.RefundAuthorizerSignature = evm.BytesToHex(authSig)
		if len(claims) > 0 {
			claimAuthSig, err := m.scheme.SignClaimBatch(ctx, claims, string(m.network))
			if err != nil {
				return nil, fmt.Errorf("sign claim batch for %s: %w", normalizedId, err)
			}
			refund.ClaimAuthorizerSignature = evm.BytesToHex(claimAuthSig)
		}
	}

	resp, err := m.facilitatorSettle(ctx, refund.ToMap(), target.ChannelConfig.ReceiverAuthorizer)
	if err != nil {
		return nil, fmt.Errorf("refund settle for %s: %w", normalizedId, err)
	}
	if !resp.Success {
		return nil, fmt.Errorf("%s", formatFacilitatorFailure("Refund", resp))
	}

	held, holdErr := channelIsHeld(ctx, m.scheme.GetLockStorage(), normalizedId)
	if holdErr != nil {
		return nil, holdErr
	}
	if held {
		return &RefundResult{Channel: normalizedId, Transaction: resp.Transaction}, nil
	}

	// Drop the session so it doesn't churn through future refund cycles.
	_, _ = m.scheme.storage.UpdateChannel(ctx, normalizedId, func(*ChannelSession) *ChannelSession {
		return nil
	})

	return &RefundResult{Channel: normalizedId, Transaction: resp.Transaction}, nil
}

// updateClaimedSessions advances each session's TotalClaimed to the just-claimed
// cumulative amount so GetClaimableVouchers stops returning the same channel
// until a fresh voucher pushes ChargedCumulativeAmount higher.
func (m *BatchSettlementChannelManager) updateClaimedSessions(ctx context.Context, claims []batchsettlement.BatchSettlementVoucherClaim) error {
	return ApplyClaimedTotals(ctx, m.scheme.GetStorage(), claims, string(m.network))
}

func (m *BatchSettlementChannelManager) assertRefundAllowed() error {
	if m.scheme.IsFacilitatorManagedVoucherStore(m.network) {
		return errors.New("cooperative refunds are client-initiated in facilitator-managed mode")
	}
	return nil
}

// getIdleChannelsForRefund returns channels that have been idle for at least
// `idleSecs` seconds and still hold a non-zero balance. Skips channels with a
// live admission lock. Lock-store I/O is treated as not held;
// implementation/parse errors fail closed.
//
// Callers wanting "refund all idle channels" should inline this predicate
// inside their SelectRefundChannels callback.
func (m *BatchSettlementChannelManager) getIdleChannelsForRefund(ctx context.Context, idleSecs int) ([]*ChannelSession, error) {
	if idleSecs <= 0 {
		return nil, nil
	}
	idleAt := time.Now().UnixMilli() - int64(idleSecs)*1000
	page, err := QueryChannels(ctx, m.scheme.GetStorage(), ChannelQuery{
		Kind:           QueryKindIdleRefundable,
		IdleAtOrBefore: &idleAt,
	}, nil)
	if err != nil {
		return nil, err
	}
	lock := m.scheme.GetLockStorage()
	inNetwork := m.filterInNetwork(page.Items)
	out := make([]*ChannelSession, 0, len(inNetwork))
	for _, c := range inNetwork {
		held, holdErr := channelIsHeld(ctx, lock, c.ChannelId)
		if holdErr != nil {
			return nil, holdErr
		}
		if held {
			continue
		}
		out = append(out, c)
	}
	return out, nil
}

// buildSettlePaymentPayloadMap produces the v2 PaymentPayload JSON map for
// `settle(receiver, token)`. The manager passes `(payload, requirements)` to
// the FacilitatorClient as marshaled JSON, so we keep this as a map shape that
// matches `BatchSettlementSettlePayload.ToMap()`.
func (m *BatchSettlementChannelManager) buildSettlePaymentPayloadMap() map[string]interface{} {
	settle := &batchsettlement.BatchSettlementSettlePayload{
		Type:     "settle",
		Receiver: m.receiver,
		Token:    m.token,
	}
	return settle.ToMap()
}

// facilitatorSettle marshals the (payload, requirements) pair this manager uses
// for its claim/settle/refund calls and forwards them to the facilitator.
func (m *BatchSettlementChannelManager) facilitatorSettle(ctx context.Context, payloadMap map[string]interface{}, receiverAuthorizer string) (*x402.SettleResponse, error) {
	requirements := m.requirementsMap(receiverAuthorizer)
	payloadBytes, err := json.Marshal(map[string]interface{}{
		"x402Version": 2,
		"payload":     payloadMap,
		"accepted":    requirements,
	})
	if err != nil {
		return nil, fmt.Errorf("marshal payload: %w", err)
	}
	requirementsBytes, err := json.Marshal(requirements)
	if err != nil {
		return nil, fmt.Errorf("marshal requirements: %w", err)
	}
	return m.facilitator.Settle(ctx, payloadBytes, requirementsBytes)
}

// requirementsMap returns the minimal PaymentRequirements shape used for the
// manager's own facilitator calls.
func (m *BatchSettlementChannelManager) requirementsMap(receiverAuthorizer string) map[string]interface{} {
	extra := map[string]interface{}{}
	if receiverAuthorizer != "" {
		extra["receiverAuthorizer"] = receiverAuthorizer
	}
	return map[string]interface{}{
		"scheme":            batchsettlement.SchemeBatched,
		"network":           string(m.network),
		"asset":             m.token,
		"amount":            "0",
		"payTo":             m.receiver,
		"maxTimeoutSeconds": 0,
		"extra":             extra,
	}
}
