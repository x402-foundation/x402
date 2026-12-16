package server

import (
	"encoding/json"
	"fmt"
)

// toJSONValue returns v as a client decodes it from the 402 response, so a
// typed Go value is read like the JSON it encodes to.
func toJSONValue(v interface{}) (interface{}, error) {
	b, err := json.Marshal(v)
	if err != nil {
		return nil, err
	}
	var decoded interface{}
	err = json.Unmarshal(b, &decoded)
	return decoded, err
}

// truthy is JavaScript truthiness of a decoded JSON value.
func truthy(v interface{}) bool {
	switch v := v.(type) {
	case nil:
		return false
	case bool:
		return v
	case string:
		return v != ""
	case float64:
		return v != 0
	}
	return true
}

// jsProperty reads v[key] of a decoded JSON value as text; a missing key or a
// value that is not an object reads as "undefined".
func jsProperty(v interface{}, key string) string {
	object, ok := v.(map[string]interface{})
	if !ok {
		return "undefined"
	}
	field, ok := object[key]
	if !ok {
		return "undefined"
	}
	if s, ok := field.(string); ok {
		return s
	}
	return fmt.Sprint(field)
}
