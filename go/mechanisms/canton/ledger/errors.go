package ledger

import (
	"errors"
	"net/http"
)

// Codes carried by *Error.
const (
	// CodeHTTPError is a non-2xx response; Error.Status holds its status.
	CodeHTTPError = "HTTP_ERROR"
	// CodeTimeout is a request that reached its deadline.
	CodeTimeout = "TIMEOUT"
	// CodeTransportError is any other failed request, including an unreadable body.
	CodeTransportError = "TRANSPORT_ERROR"
	// CodeInvalidResponse is a response without the expected content.
	CodeInvalidResponse = "INVALID_RESPONSE"
	// CodeSubmissionFailed is a completion that rejected the submission.
	CodeSubmissionFailed = "SUBMISSION_FAILED"
	// CodeDuplicateSubmission is a completion reporting the command as already accepted.
	CodeDuplicateSubmission = "DUPLICATE_SUBMISSION"
	// CodeUnsupported is a call the configured Scan cannot serve.
	CodeUnsupported = "UNSUPPORTED"
)

// Error is a participant or Scan failure.
type Error struct {
	Code    string
	Message string
	// Status is the HTTP status of a CodeHTTPError.
	Status int
	// ResponseBody is the start of an error response, for diagnostics.
	ResponseBody string
	// Err is the underlying failure, if any.
	Err error
}

func (e *Error) Error() string { return e.Message }

func (e *Error) Unwrap() error { return e.Err }

func invalidResponse(message string) *Error {
	return &Error{Code: CodeInvalidResponse, Message: message}
}

// errorCode is the Code of the *Error in err's chain, or "".
func errorCode(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Code
	}
	return ""
}

// httpStatus is the status of an HTTP_ERROR in err's chain.
func httpStatus(err error) (int, bool) {
	var e *Error
	if errors.As(err, &e) && e.Code == CodeHTTPError {
		return e.Status, true
	}
	return 0, false
}

// definiteExecuteRefusals are the /execute statuses proving the submission was
// not accepted. 408, 409, 499 and any other status stay unknown.
var definiteExecuteRefusals = map[int]bool{
	http.StatusBadRequest:            true,
	http.StatusUnauthorized:          true,
	http.StatusForbidden:             true,
	http.StatusNotFound:              true,
	http.StatusRequestEntityTooLarge: true,
	http.StatusUnprocessableEntity:   true,
	http.StatusTooManyRequests:       true,
}

// facilitatorSideRefusals are refusals caused by the caller's own access
// (credentials, a missing route, a rate limit) rather than the transaction.
var facilitatorSideRefusals = map[int]bool{
	http.StatusUnauthorized:    true,
	http.StatusForbidden:       true,
	http.StatusNotFound:        true,
	http.StatusTooManyRequests: true,
}

func isDefiniteExecuteRefusal(err error) bool {
	status, ok := httpStatus(err)
	return ok && definiteExecuteRefusals[status]
}

// IsFacilitatorSideRefusal reports an HTTP 401, 403, 404 or 429 refusal: the
// request was refused for the caller's access, not for the transaction.
func IsFacilitatorSideRefusal(err error) bool {
	status, ok := httpStatus(err)
	return ok && facilitatorSideRefusals[status]
}
