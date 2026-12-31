package paymentchannels

import (
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
)

// orderRentCleanupScan resumes a budget-limited backlog from where the previous
// pass stopped, so a backlog bigger than MaxTxsPerRun eventually reaches every
// record instead of only ever reprocessing the same earliest ones. Storage
// promises no ordering, so the manager sorts first: otherwise the cursor would
// mean something different on every storage implementation.
func TestOrderRentCleanupScan(t *testing.T) {
	sorted := []PaymentChannelRecord{{ChannelID: "a"}, {ChannelID: "b"}, {ChannelID: "c"}}
	unordered := []PaymentChannelRecord{{ChannelID: "c"}, {ChannelID: "a"}, {ChannelID: "b"}}

	assert.Equal(t, sorted, orderRentCleanupScan(unordered, ""), "no cursor scans from the start, in order")
	assert.Equal(t,
		[]PaymentChannelRecord{{ChannelID: "b"}, {ChannelID: "c"}, {ChannelID: "a"}},
		orderRentCleanupScan(unordered, "b"),
	)
	assert.Equal(t,
		[]PaymentChannelRecord{{ChannelID: "c"}, {ChannelID: "a"}, {ChannelID: "b"}},
		orderRentCleanupScan(unordered, "c"),
	)
	assert.Equal(t, sorted, orderRentCleanupScan(unordered, "gone"),
		"a cursor no longer present scans from the start")
	assert.Equal(t,
		[]PaymentChannelRecord{{ChannelID: "c"}, {ChannelID: "a"}, {ChannelID: "b"}},
		unordered,
		"the caller's slice is left alone",
	)
}

// Abandon-closing one second early would seal a channel the client can still
// spend against, so the due check is exact at the boundary. The clock is a
// fixed value here: Cleanup reads time.Now() once per pass and passes it in, so
// a test through Cleanup cannot pin the second it runs in.
func TestOpenChannelDueBoundaryIsExact(t *testing.T) {
	const (
		now   = int64(1_700_000_000)
		grace = int64(120)
		idle  = int64(3600)
	)

	tests := []struct {
		name   string
		policy OpenAbandonPolicy
		record PaymentChannelRecord
		want   bool
	}{
		{name: "expiry: one second before grace elapses", policy: OpenAbandonPolicyExpiry, record: PaymentChannelRecord{ExpiresAt: now - grace + 1}, want: false},
		{name: "expiry: exactly at grace", policy: OpenAbandonPolicyExpiry, record: PaymentChannelRecord{ExpiresAt: now - grace}, want: true},
		{name: "expiry: one second after grace", policy: OpenAbandonPolicyExpiry, record: PaymentChannelRecord{ExpiresAt: now - grace - 1}, want: true},
		{name: "idle with expiry: one second before grace elapses", policy: OpenAbandonPolicyIdle, record: PaymentChannelRecord{ExpiresAt: now - grace + 1}, want: false},
		{name: "idle with expiry: exactly at grace", policy: OpenAbandonPolicyIdle, record: PaymentChannelRecord{ExpiresAt: now - grace}, want: true},
		{name: "idle without expiry: one second before the idle window", policy: OpenAbandonPolicyIdle, record: PaymentChannelRecord{LastActivityAt: time.Unix(now-idle+1, 0)}, want: false},
		{name: "idle without expiry: exactly at the idle window", policy: OpenAbandonPolicyIdle, record: PaymentChannelRecord{LastActivityAt: time.Unix(now-idle, 0)}, want: true},
	}

	for _, test := range tests {
		t.Run(test.name, func(t *testing.T) {
			assert.Equal(t, test.want, openChannelDue(test.policy, test.record, now, grace, idle))
		})
	}
}
