package paymentchannels

import (
	"context"
	"errors"
	"fmt"
	"sync"

	solana "github.com/gagliardetto/solana-go"
	"github.com/gagliardetto/solana-go/rpc"

	"github.com/x402-foundation/x402/go/v2/types"
)

type settlementAccountRead struct {
	label   string
	owner   solana.PublicKey
	ata     solana.PublicKey
	ataErr  error
	account *rpc.GetAccountInfoResult
	err     error
}

// SettlementAccountsRead is the in-flight payer, recipient, and treasury ATA reads.
// Result reports them in that order, not in completion order.
type SettlementAccountsRead struct {
	reason  string
	mint    solana.PublicKey
	program solana.PublicKey
	prepErr error
	reads   []*settlementAccountRead
	done    chan struct{}
}

// SettlementAccountsArgs selects the accounts a settlement check reads.
type SettlementAccountsArgs struct {
	Payer        string
	TokenProgram string
	// TreasuryOwner overrides the program's treasury owner; the zero key keeps it.
	TreasuryOwner solana.PublicKey
	// Reason is the scheme error code that prefixes each failure.
	Reason string
}

// StartSettlementAccountsRead reads the payer, recipient, and treasury ATAs before the sponsor co-signs.
// Distribute sends an unusable payer or recipient account's share to the
// treasury without failing, so simulating it does not catch one.
func StartSettlementAccountsRead(ctx context.Context, signer PaymentChannelFacilitatorSigner, requirements types.PaymentRequirements, args SettlementAccountsArgs) *SettlementAccountsRead {
	read := &SettlementAccountsRead{reason: args.Reason, done: make(chan struct{})}
	mint, err := solana.PublicKeyFromBase58(requirements.Asset)
	if err != nil {
		return read.fail(err)
	}
	program, err := solana.PublicKeyFromBase58(args.TokenProgram)
	if err != nil {
		return read.fail(err)
	}
	read.mint, read.program = mint, program

	for _, item := range []struct {
		label string
		value string
	}{
		{"payer", args.Payer},
		{"recipient", requirements.PayTo},
		{"payment-channel treasury", ResolveTreasuryOwner(args.TreasuryOwner, requirements.Network).String()},
	} {
		owner, err := solana.PublicKeyFromBase58(item.value)
		if err != nil {
			return read.fail(err)
		}
		read.reads = append(read.reads, &settlementAccountRead{label: item.label, owner: owner})
	}

	var wg sync.WaitGroup
	for _, item := range read.reads {
		item.ata, item.ataErr = FindATA(item.owner, mint, program)
		if item.ataErr != nil {
			continue
		}
		wg.Add(1)
		go func(item *settlementAccountRead) {
			defer wg.Done()
			item.account, item.err = signer.GetAccountInfo(ctx, item.ata, requirements.Network, &rpc.GetAccountInfoOpts{
				Encoding:   solana.EncodingBase64,
				Commitment: StateCommitment,
			})
		}(item)
	}
	go func() {
		wg.Wait()
		close(read.done)
	}()
	return read
}

func (r *SettlementAccountsRead) fail(err error) *SettlementAccountsRead {
	r.prepErr = err
	close(r.done)
	return r
}

// Result returns the first unusable account in payer, recipient, treasury order.
// A cancelled ctx returns only while the reads are still running.
func (r *SettlementAccountsRead) Result(ctx context.Context, deposit uint64) error {
	select {
	case <-r.done:
	default:
		select {
		case <-r.done:
		case <-ctx.Done():
			return fmt.Errorf("%s: read settlement accounts: %w", r.reason, ctx.Err())
		}
	}
	if r.prepErr != nil {
		return r.prepErr
	}
	for _, item := range r.reads {
		if item.ataErr != nil {
			return item.ataErr
		}
		if item.err != nil && !errors.Is(item.err, rpc.ErrNotFound) {
			return fmt.Errorf("%s: read %s ATA %s: %w", r.reason, item.label, item.ata, item.err)
		}
		if item.account == nil || item.account.Value == nil {
			return fmt.Errorf("%s: missing %s ATA: %s", r.reason, item.label, item.ata)
		}
		data := item.account.GetBinary()
		if problem := UnusableSettlementAccount(item.account.Value.Owner, data, item.owner, r.mint, r.program); problem != "" {
			return fmt.Errorf("%s: %s ATA %s %s", r.reason, item.label, item.ata, problem)
		}
		if item.label == "payer" {
			decoded, _ := DecodeTokenAccount(data)
			if decoded.Amount < deposit {
				return fmt.Errorf("%s: payer ATA %s holds %d, less than the %d deposit", r.reason, item.ata, decoded.Amount, deposit)
			}
		}
	}
	return nil
}
