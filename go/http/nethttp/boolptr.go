package nethttp

// BoolPtr returns a pointer to v.
//
// It exists because Config.SyncFacilitatorOnStart is a *bool: unset and an explicit false are different values,
// and a caller that wants "off" has to say so with a pointer. Exporting one helper keeps every caller in the repo
// from inventing its own local variable, and keeps the intent visible at the call site.
func BoolPtr(v bool) *bool { return &v }
