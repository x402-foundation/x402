package bazaar_test

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/extensions/bazaar"
	v1 "github.com/x402-foundation/x402/go/v2/extensions/v1"
	x402http "github.com/x402-foundation/x402/go/v2/http"
)

func TestDeclareDiscoveryExtension_GET(t *testing.T) {
	t.Run("should create a valid GET extension with query params", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{
				"query": "test",
				"limit": 10,
			},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"query": map[string]interface{}{"type": "string"},
					"limit": map[string]interface{}{"type": "number"},
				},
				"required": []string{"query"},
			},
			"",
			nil,
		)

		require.NoError(t, err)
		assert.NotNil(t, extension.Info)
		assert.NotNil(t, extension.Schema)

		queryInput, ok := extension.Info.Input.(bazaar.QueryInput)
		require.True(t, ok, "Expected QueryInput type")
		assert.Equal(t, bazaar.MethodGET, queryInput.Method)
		assert.Equal(t, "http", queryInput.Type)
		assert.NotNil(t, queryInput.QueryParams)
		assert.Equal(t, "test", queryInput.QueryParams["query"])
		assert.Equal(t, 10, queryInput.QueryParams["limit"])
	})

	t.Run("should create a GET extension with output example", func(t *testing.T) {
		outputExample := map[string]interface{}{
			"results": []interface{}{},
			"total":   0,
		}

		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"query": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"query": map[string]interface{}{"type": "string"},
				},
			},
			"",
			&bazaar.OutputConfig{
				Example: outputExample,
			},
		)

		require.NoError(t, err)
		assert.NotNil(t, extension.Info.Output)
		assert.Equal(t, outputExample, extension.Info.Output.Example)
	})
}

func TestDeclareDiscoveryExtension_POST(t *testing.T) {
	t.Run("should create a valid POST extension with JSON body", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{
				"name": "John",
				"age":  30,
			},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"name": map[string]interface{}{"type": "string"},
					"age":  map[string]interface{}{"type": "number"},
				},
				"required": []string{"name"},
			},
			bazaar.BodyTypeJSON,
			nil,
		)

		require.NoError(t, err)

		bodyInput, ok := extension.Info.Input.(bazaar.BodyInput)
		require.True(t, ok, "Expected BodyInput type")
		assert.Equal(t, bazaar.MethodPOST, bodyInput.Method)
		assert.Equal(t, "http", bodyInput.Type)
		assert.Equal(t, bazaar.BodyTypeJSON, bodyInput.BodyType)

		bodyMap, ok := bodyInput.Body.(map[string]interface{})
		require.True(t, ok)
		assert.Equal(t, "John", bodyMap["name"])
		assert.Equal(t, 30, bodyMap["age"])
	})

	t.Run("should default to JSON body type if not specified", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"data": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"data": map[string]interface{}{"type": "string"},
				},
			},
			"", // empty bodyType
			nil,
		)

		require.NoError(t, err)

		bodyInput, ok := extension.Info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.BodyTypeJSON, bodyInput.BodyType)
	})

	t.Run("should support form-data body type", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"file": "upload.pdf"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"file": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeFormData,
			nil,
		)

		require.NoError(t, err)

		bodyInput, ok := extension.Info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.BodyTypeFormData, bodyInput.BodyType)
	})
}

func TestDeclareDiscoveryExtension_OtherMethods(t *testing.T) {
	t.Run("should create a valid PUT extension", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPUT,
			map[string]interface{}{
				"id":   "123",
				"name": "Updated",
			},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"id":   map[string]interface{}{"type": "string"},
					"name": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeJSON,
			nil,
		)

		require.NoError(t, err)

		bodyInput, ok := extension.Info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPUT, bodyInput.Method)
	})

	t.Run("should create a valid PATCH extension", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPATCH,
			map[string]interface{}{"status": "active"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"status": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeJSON,
			nil,
		)

		require.NoError(t, err)

		bodyInput, ok := extension.Info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPATCH, bodyInput.Method)
	})

	t.Run("should create a valid DELETE extension", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodDELETE,
			map[string]interface{}{"id": "123"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"id": map[string]interface{}{"type": "string"},
				},
			},
			"",
			nil,
		)

		require.NoError(t, err)

		queryInput, ok := extension.Info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodDELETE, queryInput.Method)
	})

	t.Run("should create a valid HEAD extension", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodHEAD,
			nil,
			nil,
			"",
			nil,
		)

		require.NoError(t, err)

		queryInput, ok := extension.Info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodHEAD, queryInput.Method)
	})

	t.Run("should return error for unsupported method", func(t *testing.T) {
		_, err := bazaar.DeclareDiscoveryExtension(
			"INVALID",
			nil,
			nil,
			"",
			nil,
		)

		assert.Error(t, err)
		assert.Contains(t, err.Error(), "unsupported HTTP method")
	})
}

func TestValidateDiscoveryExtension(t *testing.T) {
	t.Run("should validate a correct GET extension", func(t *testing.T) {
		extension, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"query": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"query": map[string]interface{}{"type": "string"},
				},
			},
			"",
			nil,
		)

		result := bazaar.ValidateDiscoveryExtension(extension)
		assert.True(t, result.Valid)
		assert.Nil(t, result.Errors)
	})

	t.Run("should validate a correct POST extension", func(t *testing.T) {
		extension, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"name": "John"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"name": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeJSON,
			nil,
		)

		result := bazaar.ValidateDiscoveryExtension(extension)
		assert.True(t, result.Valid)
	})
}

func TestValidateDiscoveryExtensionSpec(t *testing.T) {
	t.Run("should pass for valid HTTP GET extension", func(t *testing.T) {
		ext, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"q": "test"},
			bazaar.JSONSchema{"properties": map[string]interface{}{"q": map[string]interface{}{"type": "string"}}},
			"",
			nil,
		)
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.True(t, result.Valid)
	})

	t.Run("should pass for valid HTTP POST extension", func(t *testing.T) {
		ext, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"name": "foo"},
			bazaar.JSONSchema{"properties": map[string]interface{}{"name": map[string]interface{}{"type": "string"}}},
			bazaar.BodyTypeJSON,
			nil,
		)
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.True(t, result.Valid)
	})

	t.Run("should pass for pre-enrichment HTTP extension (no method)", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.QueryInput{Type: "http"},
			},
			Schema: bazaar.JSONSchema{},
		}
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.True(t, result.Valid)
	})

	t.Run("should fail for invalid input.type", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.QueryInput{Type: "grpc"},
			},
			Schema: bazaar.JSONSchema{},
		}
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.False(t, result.Valid)
		assert.Contains(t, result.Errors[0], "input.type")
	})

	t.Run("should fail for invalid HTTP method", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.QueryInput{Type: "http", Method: "DESTROY"},
			},
			Schema: bazaar.JSONSchema{},
		}
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.False(t, result.Valid)
		assert.Contains(t, result.Errors[0], "method")
	})

	t.Run("should fail for invalid bodyType", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.BodyInput{Type: "http", Method: "POST", BodyType: "xml"},
			},
			Schema: bazaar.JSONSchema{},
		}
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.False(t, result.Valid)
		assert.Contains(t, result.Errors[0], "bodyType")
	})

	t.Run("should fail when bodyType set with non-body method", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.BodyInput{Type: "http", Method: "GET", BodyType: "json"},
			},
			Schema: bazaar.JSONSchema{},
		}
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.False(t, result.Valid)
		hasBodyMethodErr := false
		for _, e := range result.Errors {
			if strings.Contains(e, "not a body method") {
				hasBodyMethodErr = true
			}
		}
		assert.True(t, hasBodyMethodErr)
	})

	t.Run("should fail when a body method has no bodyType", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.QueryInput{Type: "http", Method: "POST"},
			},
			Schema: bazaar.JSONSchema{},
		}
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		require.False(t, result.Valid)
		assert.Contains(t, result.Errors[0], `bodyType is required for body method "POST"`)
	})

	t.Run("should fail for a method that is not a string", func(t *testing.T) {
		for _, method := range []interface{}{123, []interface{}{"POST"}, map[string]interface{}{}} {
			ext := bazaar.DiscoveryExtension{
				Info: bazaar.DiscoveryInfo{
					Input: map[string]interface{}{"type": "http", "method": method, "bodyType": "json"},
				},
				Schema: bazaar.JSONSchema{},
			}
			result := bazaar.ValidateDiscoveryExtensionSpec(ext)
			require.False(t, result.Valid, "method %v", method)
			assert.Contains(t, result.Errors[0], "info.input.method must be one of")
		}
	})

	t.Run("should read a null method as no method", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: map[string]interface{}{"type": "http", "method": nil},
			},
			Schema: bazaar.JSONSchema{},
		}
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.True(t, result.Valid)
	})

	t.Run("should pass for pre-enrichment body extension (no method)", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.BodyInput{Type: "http", BodyType: "json"},
			},
			Schema: bazaar.JSONSchema{},
		}
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.True(t, result.Valid)
	})

	t.Run("should fail for MCP missing toolName", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info:   bazaar.DiscoveryInfo{},
			Schema: bazaar.JSONSchema{},
		}
		extJSON := `{"info":{"input":{"type":"mcp","inputSchema":{"type":"object"}}},"schema":{}}`
		_ = json.Unmarshal([]byte(extJSON), &ext)
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.False(t, result.Valid)
		assert.Contains(t, result.Errors[0], "toolName")
	})

	t.Run("should fail for MCP missing inputSchema", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info:   bazaar.DiscoveryInfo{},
			Schema: bazaar.JSONSchema{},
		}
		extJSON := `{"info":{"input":{"type":"mcp","toolName":"t"}},"schema":{}}`
		_ = json.Unmarshal([]byte(extJSON), &ext)
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.False(t, result.Valid)
		assert.Contains(t, result.Errors[0], "inputSchema")
	})

	t.Run("should fail for MCP invalid transport", func(t *testing.T) {
		ext := bazaar.DiscoveryExtension{
			Info:   bazaar.DiscoveryInfo{},
			Schema: bazaar.JSONSchema{},
		}
		extJSON := `{"info":{"input":{"type":"mcp","toolName":"t","inputSchema":{"type":"object"},"transport":"websocket"}},"schema":{}}`
		_ = json.Unmarshal([]byte(extJSON), &ext)
		result := bazaar.ValidateDiscoveryExtensionSpec(ext)
		assert.False(t, result.Valid)
		assert.Contains(t, result.Errors[0], "transport")
	})
}

// A schema that admits any input with a type and a method, as a resource may supply.
// The spec rules must reject the declarations below even though this schema admits them.
func permissiveInputSchema() bazaar.JSONSchema {
	return bazaar.JSONSchema{
		"type": "object",
		"properties": map[string]interface{}{
			"input": map[string]interface{}{
				"type":     "object",
				"required": []interface{}{"type", "method"},
			},
		},
		"required": []interface{}{"input"},
	}
}

func TestExtractRejectsInputMatchingNeitherHTTPStructure(t *testing.T) {
	cases := []struct {
		name  string
		input map[string]interface{}
		err   string
	}{
		{
			name:  "body method without bodyType",
			input: map[string]interface{}{"type": "http", "method": "POST"},
			err:   `bodyType is required for body method "POST"`,
		},
		{
			name:  "query method with bodyType",
			input: map[string]interface{}{"type": "http", "method": "GET", "bodyType": "json", "body": map[string]interface{}{}},
			err:   `method "GET" is not a body method`,
		},
	}

	for _, tc := range cases {
		extension := map[string]interface{}{
			"info":   map[string]interface{}{"input": tc.input},
			"schema": permissiveInputSchema(),
		}
		var typed bazaar.DiscoveryExtension
		raw, _ := json.Marshal(extension)
		require.NoError(t, json.Unmarshal(raw, &typed))
		require.True(t, bazaar.ValidateDiscoveryExtension(typed).Valid, "schema alone admits %s", tc.name)

		t.Run(tc.name+": payment payload", func(t *testing.T) {
			requirements := x402.PaymentRequirements{Scheme: "exact", Network: "eip155:8453"}
			payloadBytes, _ := json.Marshal(x402.PaymentPayload{
				X402Version: 2,
				Accepted:    requirements,
				Payload:     map[string]interface{}{},
				Resource:    &x402.ResourceInfo{URL: "https://api.example.com/data"},
				Extensions:  map[string]interface{}{bazaar.BAZAAR.Key(): extension},
			})
			requirementsBytes, _ := json.Marshal(requirements)

			info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
			require.Error(t, err)
			assert.Nil(t, info)
			assert.Contains(t, err.Error(), tc.err)
		})

		t.Run(tc.name+": payment required", func(t *testing.T) {
			paymentRequiredBytes, _ := json.Marshal(x402.PaymentRequired{
				X402Version: 2,
				Resource:    &x402.ResourceInfo{URL: "https://api.example.com/data"},
				Accepts:     []x402.PaymentRequirements{{Scheme: "exact", Network: "eip155:8453", Amount: "1000"}},
				Extensions:  map[string]interface{}{bazaar.BAZAAR.Key(): extension},
			})

			info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
			require.Error(t, err)
			assert.Nil(t, info)
			assert.Contains(t, err.Error(), tc.err)
		})

		t.Run(tc.name+": extension helpers", func(t *testing.T) {
			_, err := bazaar.ExtractDiscoveryInfoFromExtension(typed, true)
			require.Error(t, err)
			assert.Contains(t, err.Error(), tc.err)

			result := bazaar.ValidateAndExtract(typed)
			assert.False(t, result.Valid)
			assert.Nil(t, result.Info)
			assert.Contains(t, strings.Join(result.Errors, ", "), tc.err)
		})
	}
}

func TestExtractDiscoveryInfoFromExtension(t *testing.T) {
	t.Run("should extract info from a valid extension", func(t *testing.T) {
		extension, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"query": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"query": map[string]interface{}{"type": "string"},
				},
			},
			"",
			nil,
		)

		info, err := bazaar.ExtractDiscoveryInfoFromExtension(extension, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		queryInput, ok := info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodGET, queryInput.Method)
		assert.Equal(t, "http", queryInput.Type)
	})

	t.Run("should extract info without validation when validate=false", func(t *testing.T) {
		extension, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"name": "John"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"name": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeJSON,
			nil,
		)

		info, err := bazaar.ExtractDiscoveryInfoFromExtension(extension, false)
		require.NoError(t, err)
		require.NotNil(t, info)
	})
}

func TestExtractDiscoveredResourceFromPaymentPayload_FullFlow(t *testing.T) {
	t.Run("should extract info from v2 PaymentPayload with extensions", func(t *testing.T) {
		extension, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"userId": "123"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"userId": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeJSON,
			nil,
		)

		requirements := x402.PaymentRequirements{
			Scheme:  "exact",
			Network: "eip155:8453",
		}

		paymentPayload := x402.PaymentPayload{
			X402Version: 2,
			Accepted:    requirements,
			Payload:     map[string]interface{}{},
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/data",
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		}

		// Marshal to bytes (new signature)
		payloadBytes, _ := json.Marshal(paymentPayload)
		requirementsBytes, _ := json.Marshal(requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		bodyInput, ok := info.DiscoveryInfo.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPOST, bodyInput.Method)
		assert.Equal(t, "http", bodyInput.Type)
		assert.Equal(t, "https://api.example.com/data", info.ResourceURL)
		assert.Equal(t, 2, info.X402Version)
	})

	t.Run("should extract info from v1 PaymentRequirements", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"scheme":            "exact",
			"network":           "eip155:8453",
			"maxAmountRequired": "10000",
			"resource":          "https://api.example.com/data",
			"description":       "Get data",
			"mimeType":          "application/json",
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"type":         "http",
					"method":       "GET",
					"discoverable": true,
					"queryParams": map[string]interface{}{
						"q": "test",
					},
				},
			},
			"payTo":             "0x...",
			"maxTimeoutSeconds": 300,
			"asset":             "0x...",
		}

		v1Payload := map[string]interface{}{
			"x402Version": 1,
			"scheme":      "exact",
			"network":     "eip155:8453",
			"payload":     map[string]interface{}{},
		}

		// Marshal to bytes (new signature)
		payloadBytes, _ := json.Marshal(v1Payload)
		requirementsBytes, _ := json.Marshal(v1Requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		queryInput, ok := info.DiscoveryInfo.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodGET, queryInput.Method)
		assert.Equal(t, "http", queryInput.Type)
		assert.Equal(t, "https://api.example.com/data", info.ResourceURL)
		assert.Equal(t, 1, info.X402Version)
	})

	t.Run("should strip query params from v2 resourceUrl", func(t *testing.T) {
		extension, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"city": "NYC"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"city": map[string]interface{}{"type": "string"},
				},
			},
			"",
			nil,
		)

		requirements := x402.PaymentRequirements{
			Scheme:  "exact",
			Network: "eip155:8453",
		}

		paymentPayload := x402.PaymentPayload{
			X402Version: 2,
			Accepted:    requirements,
			Payload:     map[string]interface{}{},
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/weather?city=NYC&units=metric",
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		}

		payloadBytes, _ := json.Marshal(paymentPayload)
		requirementsBytes, _ := json.Marshal(requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "https://api.example.com/weather", info.ResourceURL)
	})

	t.Run("should strip hash sections from v2 resourceUrl", func(t *testing.T) {
		extension, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{},
			bazaar.JSONSchema{"properties": map[string]interface{}{}},
			"",
			nil,
		)

		requirements := x402.PaymentRequirements{
			Scheme:  "exact",
			Network: "eip155:8453",
		}

		paymentPayload := x402.PaymentPayload{
			X402Version: 2,
			Accepted:    requirements,
			Payload:     map[string]interface{}{},
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/docs#section-1",
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		}

		payloadBytes, _ := json.Marshal(paymentPayload)
		requirementsBytes, _ := json.Marshal(requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "https://api.example.com/docs", info.ResourceURL)
	})

	t.Run("should strip both query params and hash from v2 resourceUrl", func(t *testing.T) {
		extension, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{},
			bazaar.JSONSchema{"properties": map[string]interface{}{}},
			"",
			nil,
		)

		requirements := x402.PaymentRequirements{
			Scheme:  "exact",
			Network: "eip155:8453",
		}

		paymentPayload := x402.PaymentPayload{
			X402Version: 2,
			Accepted:    requirements,
			Payload:     map[string]interface{}{},
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/page?foo=bar#anchor",
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		}

		payloadBytes, _ := json.Marshal(paymentPayload)
		requirementsBytes, _ := json.Marshal(requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "https://api.example.com/page", info.ResourceURL)
	})

	t.Run("should strip query params from v1 resourceUrl", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"scheme":            "exact",
			"network":           "eip155:8453",
			"maxAmountRequired": "10000",
			"resource":          "https://api.example.com/search?q=test&page=1",
			"description":       "Search",
			"mimeType":          "application/json",
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"type":         "http",
					"method":       "GET",
					"discoverable": true,
					"queryParams": map[string]interface{}{
						"q":    "string",
						"page": "number",
					},
				},
			},
			"payTo":             "0x...",
			"maxTimeoutSeconds": 300,
			"asset":             "0x...",
		}

		v1Payload := map[string]interface{}{
			"x402Version": 1,
			"scheme":      "exact",
			"network":     "eip155:8453",
			"payload":     map[string]interface{}{},
		}

		payloadBytes, _ := json.Marshal(v1Payload)
		requirementsBytes, _ := json.Marshal(v1Requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "https://api.example.com/search", info.ResourceURL)
	})

	t.Run("should strip hash sections from v1 resourceUrl", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"scheme":            "exact",
			"network":           "eip155:8453",
			"maxAmountRequired": "10000",
			"resource":          "https://api.example.com/docs#section",
			"description":       "Docs",
			"mimeType":          "application/json",
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"type":         "http",
					"method":       "GET",
					"discoverable": true,
				},
			},
			"payTo":             "0x...",
			"maxTimeoutSeconds": 300,
			"asset":             "0x...",
		}

		v1Payload := map[string]interface{}{
			"x402Version": 1,
			"scheme":      "exact",
			"network":     "eip155:8453",
			"payload":     map[string]interface{}{},
		}

		payloadBytes, _ := json.Marshal(v1Payload)
		requirementsBytes, _ := json.Marshal(v1Requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "https://api.example.com/docs", info.ResourceURL)
	})

	t.Run("should return nil when no discovery info is present", func(t *testing.T) {
		requirements := x402.PaymentRequirements{
			Scheme:  "exact",
			Network: "eip155:8453",
		}

		paymentPayload := x402.PaymentPayload{
			X402Version: 2,
			Accepted:    requirements,
			Payload:     map[string]interface{}{},
		}

		// Marshal to bytes (new signature)
		payloadBytes, _ := json.Marshal(paymentPayload)
		requirementsBytes, _ := json.Marshal(requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
		require.NoError(t, err)
		assert.Nil(t, info)
	})

	t.Run("should return error for invalid json", func(t *testing.T) {
		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload([]byte("invalid"), []byte("{}"), true)
		require.Error(t, err)
		assert.Nil(t, info)
		assert.Contains(t, err.Error(), "failed to parse version")
	})

	t.Run("should return error for unsupported version", func(t *testing.T) {
		payload := map[string]interface{}{
			"x402Version": 99,
		}
		payloadBytes, _ := json.Marshal(payload)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, []byte("{}"), true)
		require.Error(t, err)
		assert.Nil(t, info)
		assert.Contains(t, err.Error(), "unsupported version")
	})
}

func TestValidateAndExtract(t *testing.T) {
	t.Run("should return valid result with info for correct extension", func(t *testing.T) {
		extension, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"query": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"query": map[string]interface{}{"type": "string"},
				},
			},
			"",
			nil,
		)

		result := bazaar.ValidateAndExtract(extension)
		assert.True(t, result.Valid)
		assert.NotNil(t, result.Info)
		assert.Nil(t, result.Errors)
	})
}

func TestV1Transformation(t *testing.T) {
	t.Run("should extract discovery info from v1 GET with no params", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"type":         "http",
					"method":       "GET",
					"discoverable": true,
				},
				"output": nil,
			},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		require.NotNil(t, info)

		queryInput, ok := info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodGET, queryInput.Method)
		assert.Equal(t, "http", queryInput.Type)
	})

	t.Run("should extract discovery info from v1 GET with queryParams", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"discoverable": true,
					"method":       "GET",
					"queryParams": map[string]interface{}{
						"limit":  "integer parameter",
						"offset": "integer parameter",
					},
					"type": "http",
				},
				"output": map[string]interface{}{"type": "array"},
			},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		require.NotNil(t, info)

		queryInput, ok := info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodGET, queryInput.Method)
		assert.Equal(t, "integer parameter", queryInput.QueryParams["limit"])
		assert.Equal(t, "integer parameter", queryInput.QueryParams["offset"])
	})

	t.Run("should extract discovery info from v1 GET with pathParams", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"discoverable": true,
					"method":       "GET",
					"pathParams": map[string]interface{}{
						"resourceId": "string parameter",
					},
					"type": "http",
				},
				"output": map[string]interface{}{"type": "object"},
			},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		require.NotNil(t, info)

		queryInput, ok := info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, "string parameter", queryInput.PathParams["resourceId"])
	})

	t.Run("should extract discovery info from v1 POST with bodyFields", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"bodyFields": map[string]interface{}{
						"query": map[string]interface{}{
							"description": "Search query",
							"required":    true,
							"type":        "string",
						},
					},
					"bodyType":     "json",
					"discoverable": true,
					"method":       "POST",
					"type":         "http",
				},
			},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		require.NotNil(t, info)

		bodyInput, ok := info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPOST, bodyInput.Method)
		assert.Equal(t, bazaar.BodyTypeJSON, bodyInput.BodyType)

		bodyMap, ok := bodyInput.Body.(map[string]interface{})
		require.True(t, ok)
		assert.NotNil(t, bodyMap["query"])
	})

	t.Run("should extract discovery info from v1 POST with snake_case fields", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"body_fields":  nil,
					"body_type":    nil,
					"discoverable": true,
					"header_fields": map[string]interface{}{
						"X-Budget": map[string]interface{}{
							"description": "Budget",
							"required":    false,
							"type":        "string",
						},
					},
					"method":       "POST",
					"query_params": nil,
					"type":         "http",
				},
				"output": nil,
			},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		require.NotNil(t, info)

		bodyInput, ok := info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPOST, bodyInput.Method)
		assert.NotNil(t, bodyInput.Headers)
	})

	t.Run("should extract discovery info from v1 POST with bodyParams", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"bodyParams": map[string]interface{}{
						"question": map[string]interface{}{
							"description": "Question",
							"required":    true,
							"type":        "string",
							"maxLength":   500,
						},
					},
					"discoverable": true,
					"method":       "POST",
					"type":         "http",
				},
			},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		require.NotNil(t, info)

		bodyInput, ok := info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPOST, bodyInput.Method)

		bodyMap, ok := bodyInput.Body.(map[string]interface{})
		require.True(t, ok)
		assert.NotNil(t, bodyMap["question"])
	})

	t.Run("should extract discovery info from v1 POST with pathParams", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"bodyFields": map[string]interface{}{
						"name": map[string]interface{}{
							"type": "string",
						},
					},
					"discoverable": true,
					"method":       "POST",
					"pathParams": map[string]interface{}{
						"resourceId": "string parameter",
					},
					"type": "http",
				},
			},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		require.NotNil(t, info)

		bodyInput, ok := info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, "string parameter", bodyInput.PathParams["resourceId"])
	})

	t.Run("should extract discovery info from v1 POST with properties field", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"discoverable": true,
					"method":       "POST",
					"properties": map[string]interface{}{
						"message": map[string]interface{}{
							"description": "Message",
							"type":        "string",
						},
						"stream": map[string]interface{}{
							"description": "Stream",
							"type":        "boolean",
						},
					},
					"required": []string{"message"},
					"type":     "http",
				},
			},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		require.NotNil(t, info)

		bodyInput, ok := info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPOST, bodyInput.Method)

		bodyMap, ok := bodyInput.Body.(map[string]interface{})
		require.True(t, ok)
		assert.NotNil(t, bodyMap["message"])
		assert.NotNil(t, bodyMap["stream"])
	})

	t.Run("should handle v1 POST with no body content (minimal)", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"discoverable": true,
					"method":       "POST",
					"type":         "http",
				},
			},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		require.NotNil(t, info)

		bodyInput, ok := info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPOST, bodyInput.Method)
		assert.Equal(t, bazaar.BodyTypeJSON, bodyInput.BodyType)

		bodyMap, ok := bodyInput.Body.(map[string]interface{})
		require.True(t, ok)
		assert.Empty(t, bodyMap)
	})

	t.Run("should skip non-discoverable endpoints", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"discoverable": false,
					"method":       "POST",
					"type":         "http",
				},
			},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		assert.Nil(t, info)
	})

	t.Run("should handle missing outputSchema", func(t *testing.T) {
		v1Requirements := map[string]interface{}{
			"outputSchema": map[string]interface{}{},
		}

		info, err := v1.ExtractDiscoveryInfoV1(v1Requirements)
		require.NoError(t, err)
		assert.Nil(t, info)
	})
}

func TestIntegration_FullWorkflow(t *testing.T) {
	t.Run("should handle GET endpoint with output schema (e2e scenario)", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{},
			},
			"",
			&bazaar.OutputConfig{
				Example: map[string]interface{}{
					"message":   "Protected endpoint accessed successfully",
					"timestamp": "2024-01-01T00:00:00Z",
				},
				Schema: bazaar.JSONSchema{
					"properties": map[string]interface{}{
						"message":   map[string]interface{}{"type": "string"},
						"timestamp": map[string]interface{}{"type": "string"},
					},
					"required": []string{"message", "timestamp"},
				},
			},
		)

		require.NoError(t, err)

		// Validate the extension
		validation := bazaar.ValidateDiscoveryExtension(extension)
		assert.True(t, validation.Valid, "Extension should be valid")

		// Extract info
		info, err := bazaar.ExtractDiscoveryInfoFromExtension(extension, false)
		require.NoError(t, err)

		queryInput, ok := info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodGET, queryInput.Method)

		outputExample, ok := info.Output.Example.(map[string]interface{})
		require.True(t, ok)
		assert.Equal(t, "Protected endpoint accessed successfully", outputExample["message"])
		assert.Equal(t, "2024-01-01T00:00:00Z", outputExample["timestamp"])
	})

	t.Run("should handle complete v2 server-to-facilitator workflow", func(t *testing.T) {
		// 1. Server declares extension
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{
				"userId": "123",
				"action": "create",
			},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"userId": map[string]interface{}{"type": "string"},
					"action": map[string]interface{}{
						"type": "string",
						"enum": []string{"create", "update", "delete"},
					},
				},
				"required": []string{"userId", "action"},
			},
			bazaar.BodyTypeJSON,
			&bazaar.OutputConfig{
				Example: map[string]interface{}{
					"success": true,
					"id":      "new-id",
				},
			},
		)

		require.NoError(t, err)

		// 2. Server includes in PaymentRequired (simulate JSON round-trip)
		paymentRequiredJSON, _ := json.Marshal(map[string]interface{}{
			"x402Version": 2,
			"resource": map[string]interface{}{
				"url":         "/api/action",
				"description": "Execute an action",
				"mimeType":    "application/json",
			},
			"accepts": []interface{}{},
			"extensions": map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		})

		var paymentRequired map[string]interface{}
		_ = json.Unmarshal(paymentRequiredJSON, &paymentRequired)

		// 3. Facilitator receives and validates
		bazaarExtRaw := paymentRequired["extensions"].(map[string]interface{})[bazaar.BAZAAR.Key()]
		bazaarExtJSON, _ := json.Marshal(bazaarExtRaw)
		var bazaarExt bazaar.DiscoveryExtension
		_ = json.Unmarshal(bazaarExtJSON, &bazaarExt)

		validation := bazaar.ValidateDiscoveryExtension(bazaarExt)
		assert.True(t, validation.Valid)

		// 4. Facilitator extracts info for cataloging
		info, err := bazaar.ExtractDiscoveryInfoFromExtension(bazaarExt, false)
		require.NoError(t, err)

		bodyInput, ok := info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPOST, bodyInput.Method)
		assert.Equal(t, bazaar.BodyTypeJSON, bodyInput.BodyType)

		bodyMap, ok := bodyInput.Body.(map[string]interface{})
		require.True(t, ok)
		assert.Equal(t, "123", bodyMap["userId"])
		assert.Equal(t, "create", bodyMap["action"])

		outputExample, ok := info.Output.Example.(map[string]interface{})
		require.True(t, ok)
		assert.Equal(t, true, outputExample["success"])
		assert.Equal(t, "new-id", outputExample["id"])
	})

	t.Run("should handle v1-to-v2 transformation workflow", func(t *testing.T) {
		// V1 PaymentRequirements from real Bazaar data
		v1Requirements := map[string]interface{}{
			"scheme":            "exact",
			"network":           "eip155:8453",
			"maxAmountRequired": "10000",
			"resource":          "https://mesh.heurist.xyz/x402/agents/TokenResolverAgent/search",
			"description":       "Find tokens by address, ticker/symbol, or token name",
			"mimeType":          "application/json",
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"bodyFields": map[string]interface{}{
						"chain": map[string]interface{}{
							"description": "Optional chain hint",
							"type":        "string",
						},
						"query": map[string]interface{}{
							"description": "Token search query",
							"required":    true,
							"type":        "string",
						},
						"type_hint": map[string]interface{}{
							"description": "Optional type hint",
							"enum":        []string{"address", "symbol", "name"},
							"type":        "string",
						},
					},
					"bodyType":     "json",
					"discoverable": true,
					"method":       "POST",
					"type":         "http",
				},
			},
			"payTo":             "0x7d9d1821d15B9e0b8Ab98A058361233E255E405D",
			"maxTimeoutSeconds": 120,
			"asset":             "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
			"extra":             map[string]interface{}{},
		}

		v1Payload := map[string]interface{}{
			"x402Version": 1,
			"scheme":      "exact",
			"network":     "eip155:8453",
			"payload":     map[string]interface{}{},
		}

		// Marshal to bytes (new signature)
		payloadBytes, _ := json.Marshal(v1Payload)
		requirementsBytes, _ := json.Marshal(v1Requirements)

		// Facilitator extracts v1 info and transforms to v2
		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		bodyInput, ok := info.DiscoveryInfo.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPOST, bodyInput.Method)
		assert.Equal(t, "http", bodyInput.Type)
		assert.Equal(t, bazaar.BodyTypeJSON, bodyInput.BodyType)

		bodyMap, ok := bodyInput.Body.(map[string]interface{})
		require.True(t, ok)
		assert.NotNil(t, bodyMap["query"])
		assert.NotNil(t, bodyMap["chain"])
		assert.NotNil(t, bodyMap["type_hint"])

		// Verify resource URL extracted correctly
		assert.Equal(t, "https://mesh.heurist.xyz/x402/agents/TokenResolverAgent/search", info.ResourceURL)
		assert.Equal(t, "Find tokens by address, ticker/symbol, or token name", info.Description)
		assert.Equal(t, "application/json", info.MimeType)
		assert.Equal(t, 1, info.X402Version)
		require.NotNil(t, info.Extensions)
		assert.NotContains(t, info.Extensions, "outputSchema")
		bazaarExtRaw, ok := info.Extensions[bazaar.BAZAAR.Key()]
		require.True(t, ok)
		bazaarExtJSON, _ := json.Marshal(bazaarExtRaw)
		var bazaarExt bazaar.DiscoveryExtension
		require.NoError(t, json.Unmarshal(bazaarExtJSON, &bazaarExt))
		validation := bazaar.ValidateDiscoveryExtension(bazaarExt)
		assert.True(t, validation.Valid)
	})

	t.Run("should handle unified extraction for both v1 and v2", func(t *testing.T) {
		// V2 case - extensions are in PaymentPayload
		v2Extension, _ := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"limit": 10},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"limit": map[string]interface{}{"type": "number"},
				},
			},
			"",
			nil,
		)

		v2Requirements := x402.PaymentRequirements{
			Scheme:  "exact",
			Network: "eip155:8453",
		}

		v2Payload := x402.PaymentPayload{
			X402Version: 2,
			Accepted:    v2Requirements,
			Payload:     map[string]interface{}{},
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/items",
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): v2Extension,
			},
		}

		// Marshal to bytes (new signature)
		v2PayloadBytes, _ := json.Marshal(v2Payload)
		v2RequirementsBytes, _ := json.Marshal(v2Requirements)

		v2Info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(v2PayloadBytes, v2RequirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, v2Info)

		queryInput, ok := v2Info.DiscoveryInfo.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodGET, queryInput.Method)
		assert.Equal(t, 2, v2Info.X402Version)

		// V1 case - discovery info is in PaymentRequirements.outputSchema
		v1Requirements := map[string]interface{}{
			"resource": "https://api.example.com/search",
			"outputSchema": map[string]interface{}{
				"input": map[string]interface{}{
					"discoverable": true,
					"method":       "GET",
					"queryParams":  map[string]interface{}{"limit": "number"},
					"type":         "http",
				},
			},
		}

		v1Payload := map[string]interface{}{
			"x402Version": 1,
			"scheme":      "exact",
			"network":     "eip155:8453",
			"payload":     map[string]interface{}{},
		}

		// Marshal to bytes (new signature)
		v1PayloadBytes, _ := json.Marshal(v1Payload)
		v1RequirementsBytes, _ := json.Marshal(v1Requirements)

		v1Info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(v1PayloadBytes, v1RequirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, v1Info)

		queryInput2, ok := v1Info.DiscoveryInfo.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodGET, queryInput2.Method)
		assert.Equal(t, 1, v1Info.X402Version)

		// Both v1 and v2 return the same DiscoveryInfo structure
		assert.IsType(t, v2Info.DiscoveryInfo.Input, v1Info.DiscoveryInfo.Input)
	})
}

func TestExtractDiscoveredResourceFromPaymentRequired(t *testing.T) {
	t.Run("v2: should extract discovery info from PaymentRequired.extensions", func(t *testing.T) {
		// Create a v2 discovery extension
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"query": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"query": map[string]interface{}{"type": "string"},
				},
			},
			"",
			nil,
		)
		require.NoError(t, err)

		// Create a v2 PaymentRequired with extensions
		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL:         "https://api.example.com/data",
				Description: "Test resource",
				MimeType:    "application/json",
			},
			Accepts: []x402.PaymentRequirements{
				{
					Scheme:  "exact",
					Network: "eip155:8453",
					Amount:  "1000000",
				},
			},
			Extensions: map[string]interface{}{
				"bazaar": extension,
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		assert.Equal(t, "https://api.example.com/data", info.ResourceURL)
		assert.Equal(t, 2, info.X402Version)
		assert.Equal(t, "GET", info.Method)

		queryInput, ok := info.DiscoveryInfo.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodGET, queryInput.Method)
	})

	t.Run("v2: should return nil when no discovery info is present", func(t *testing.T) {
		// Create a v2 PaymentRequired without extensions
		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/data",
			},
			Accepts: []x402.PaymentRequirements{
				{
					Scheme:  "exact",
					Network: "eip155:8453",
				},
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		assert.Nil(t, info)
	})

	t.Run("v2: should extract discovery info with POST body", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"name": "John", "age": 30},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"name": map[string]interface{}{"type": "string"},
					"age":  map[string]interface{}{"type": "number"},
				},
			},
			bazaar.BodyTypeJSON,
			&bazaar.OutputConfig{
				Example: map[string]interface{}{"success": true},
			},
		)
		require.NoError(t, err)

		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/users",
			},
			Accepts: []x402.PaymentRequirements{
				{
					Scheme:  "exact",
					Network: "eip155:8453",
				},
			},
			Extensions: map[string]interface{}{
				"bazaar": extension,
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		assert.Equal(t, "POST", info.Method)
		bodyInput, ok := info.DiscoveryInfo.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.BodyTypeJSON, bodyInput.BodyType)
	})

	t.Run("v2: should strip query params from resourceUrl", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"city": "NYC"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"city": map[string]interface{}{"type": "string"},
				},
			},
			"",
			nil,
		)
		require.NoError(t, err)

		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/weather?city=NYC&units=metric",
			},
			Accepts: []x402.PaymentRequirements{
				{
					Scheme:  "exact",
					Network: "eip155:8453",
				},
			},
			Extensions: map[string]interface{}{
				"bazaar": extension,
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "https://api.example.com/weather", info.ResourceURL)
	})

	t.Run("v2: should strip hash sections from resourceUrl", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{},
			bazaar.JSONSchema{"properties": map[string]interface{}{}},
			"",
			nil,
		)
		require.NoError(t, err)

		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/docs#section-1",
			},
			Accepts: []x402.PaymentRequirements{
				{
					Scheme:  "exact",
					Network: "eip155:8453",
				},
			},
			Extensions: map[string]interface{}{
				"bazaar": extension,
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "https://api.example.com/docs", info.ResourceURL)
	})

	t.Run("v2: should strip both query params and hash from resourceUrl", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{},
			bazaar.JSONSchema{"properties": map[string]interface{}{}},
			"",
			nil,
		)
		require.NoError(t, err)

		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/page?foo=bar#anchor",
			},
			Accepts: []x402.PaymentRequirements{
				{
					Scheme:  "exact",
					Network: "eip155:8453",
				},
			},
			Extensions: map[string]interface{}{
				"bazaar": extension,
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "https://api.example.com/page", info.ResourceURL)
	})

	t.Run("v1: should strip query params from resourceUrl", func(t *testing.T) {
		v1PaymentRequired := map[string]interface{}{
			"x402Version": 1,
			"accepts": []interface{}{
				map[string]interface{}{
					"scheme":            "exact",
					"network":           "eip155:8453",
					"maxAmountRequired": "1000000",
					"resource":          "https://api.example.com/search?q=test&page=1",
					"payTo":             "0x123",
					"asset":             "0x456",
					"maxTimeoutSeconds": 300,
					"outputSchema": map[string]interface{}{
						"input": map[string]interface{}{
							"type":         "http",
							"method":       "GET",
							"discoverable": true,
							"queryParams": map[string]interface{}{
								"q":    "string",
								"page": "number",
							},
						},
					},
				},
			},
		}

		paymentRequiredBytes, _ := json.Marshal(v1PaymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "https://api.example.com/search", info.ResourceURL)
	})

	t.Run("v1: should strip hash sections from resourceUrl", func(t *testing.T) {
		v1PaymentRequired := map[string]interface{}{
			"x402Version": 1,
			"accepts": []interface{}{
				map[string]interface{}{
					"scheme":            "exact",
					"network":           "eip155:8453",
					"maxAmountRequired": "1000000",
					"resource":          "https://api.example.com/docs#section",
					"payTo":             "0x123",
					"asset":             "0x456",
					"maxTimeoutSeconds": 300,
					"outputSchema": map[string]interface{}{
						"input": map[string]interface{}{
							"type":         "http",
							"method":       "GET",
							"discoverable": true,
						},
					},
				},
			},
		}

		paymentRequiredBytes, _ := json.Marshal(v1PaymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "https://api.example.com/docs", info.ResourceURL)
	})

	t.Run("v1: should extract discovery info from accepts[0].outputSchema", func(t *testing.T) {
		// Create a v1 PaymentRequired with outputSchema in accepts[0]
		v1PaymentRequired := map[string]interface{}{
			"x402Version": 1,
			"accepts": []interface{}{
				map[string]interface{}{
					"scheme":            "exact",
					"network":           "eip155:8453",
					"maxAmountRequired": "1000000",
					"resource":          "https://api.example.com/data",
					"payTo":             "0x123",
					"asset":             "0x456",
					"maxTimeoutSeconds": 300,
					"outputSchema": map[string]interface{}{
						"input": map[string]interface{}{
							"type":         "http",
							"method":       "GET",
							"discoverable": true,
							"queryParams": map[string]interface{}{
								"query": "test",
							},
						},
					},
				},
			},
		}

		paymentRequiredBytes, _ := json.Marshal(v1PaymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		assert.Equal(t, "https://api.example.com/data", info.ResourceURL)
		assert.Equal(t, 1, info.X402Version)
		assert.Equal(t, "GET", info.Method)

		queryInput, ok := info.DiscoveryInfo.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodGET, queryInput.Method)
		require.NotNil(t, info.Extensions)
		assert.NotContains(t, info.Extensions, "outputSchema")
		_, ok = info.Extensions[bazaar.BAZAAR.Key()]
		assert.True(t, ok)
	})

	t.Run("v1: should return nil when accepts array is empty", func(t *testing.T) {
		v1PaymentRequired := map[string]interface{}{
			"x402Version": 1,
			"accepts":     []interface{}{},
		}

		paymentRequiredBytes, _ := json.Marshal(v1PaymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		assert.Nil(t, info)
	})

	t.Run("v1: should extract discovery info from POST with bodyFields", func(t *testing.T) {
		v1PaymentRequired := map[string]interface{}{
			"x402Version": 1,
			"accepts": []interface{}{
				map[string]interface{}{
					"scheme":            "exact",
					"network":           "eip155:8453",
					"maxAmountRequired": "1000000",
					"resource":          "https://api.example.com/search",
					"payTo":             "0x123",
					"asset":             "0x456",
					"maxTimeoutSeconds": 300,
					"outputSchema": map[string]interface{}{
						"input": map[string]interface{}{
							"type":         "http",
							"method":       "POST",
							"bodyType":     "json",
							"discoverable": true,
							"bodyFields": map[string]interface{}{
								"query": map[string]interface{}{
									"type":        "string",
									"description": "Search query",
								},
							},
						},
					},
				},
			},
		}

		paymentRequiredBytes, _ := json.Marshal(v1PaymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		assert.Equal(t, "POST", info.Method)
		bodyInput, ok := info.DiscoveryInfo.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.BodyTypeJSON, bodyInput.BodyType)
	})

	t.Run("should return error for invalid json", func(t *testing.T) {
		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired([]byte("invalid"), true)
		require.Error(t, err)
		assert.Nil(t, info)
		assert.Contains(t, err.Error(), "failed to parse version")
	})

	t.Run("should return error for unsupported version", func(t *testing.T) {
		paymentRequired := map[string]interface{}{
			"x402Version": 99,
			"accepts":     []interface{}{},
		}
		paymentRequiredBytes, _ := json.Marshal(paymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.Error(t, err)
		assert.Nil(t, info)
		assert.Contains(t, err.Error(), "unsupported version")
	})

	t.Run("v2: should skip validation when validate=false", func(t *testing.T) {
		// Create a simple extension (may not be fully valid)
		simpleExtension := map[string]interface{}{
			"info": map[string]interface{}{
				"input": map[string]interface{}{
					"type":   "http",
					"method": "GET",
				},
			},
			"schema": map[string]interface{}{},
		}

		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/data",
			},
			Accepts: []x402.PaymentRequirements{
				{
					Scheme:  "exact",
					Network: "eip155:8453",
				},
			},
			Extensions: map[string]interface{}{
				"bazaar": simpleExtension,
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, false)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "GET", info.Method)
	})

	t.Run("v2: should use routeTemplate as canonical URL for dynamic routes", func(t *testing.T) {
		// Mirrors the TestBazaarDynamicRoutes/should use routeTemplate for canonical URL test,
		// but exercises the ExtractDiscoveredResourceFromPaymentRequired code path so that
		// facilitators consuming payment-required responses also produce stable catalog keys.
		enrichedExt := map[string]interface{}{
			"info": map[string]interface{}{
				"input": map[string]interface{}{
					"type":   "http",
					"method": "GET",
				},
			},
			"schema":        map[string]interface{}{},
			"routeTemplate": "/products/:productId",
		}

		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/products/42",
			},
			Accepts: []x402.PaymentRequirements{
				{
					Scheme:  "exact",
					Network: "eip155:8453",
				},
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): enrichedExt,
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, false)
		require.NoError(t, err)
		require.NotNil(t, info)
		// The routeTemplate replaces the concrete URL path as the canonical catalog key
		assert.Equal(t, "https://api.example.com/products/:productId", info.ResourceURL)
		assert.Equal(t, "/products/:productId", info.RouteTemplate)
	})
}

// extractMethodEnum is a test helper that extracts the method enum from a discovery extension schema.
// It navigates: schema["properties"]["input"]["properties"]["method"]["enum"]
func extractMethodEnum(t *testing.T, schema bazaar.JSONSchema) []string {
	t.Helper()
	schemaProps := schema["properties"].(map[string]interface{})
	inputProps := schemaProps["input"].(map[string]interface{})
	inputPropsProps := inputProps["properties"].(map[string]interface{})
	methodProp := inputPropsProps["method"].(map[string]interface{})
	return methodProp["enum"].([]string)
}

// extractRequiredFields is a test helper that extracts the required array from a discovery extension schema.
// It navigates: schema["properties"]["input"]["required"]
func extractRequiredFields(t *testing.T, schema bazaar.JSONSchema) []string {
	t.Helper()
	schemaProps := schema["properties"].(map[string]interface{})
	inputProps := schemaProps["input"].(map[string]interface{})
	return inputProps["required"].([]string)
}

func TestBazaarResourceServerExtension(t *testing.T) {
	// DeclareDiscoveryExtension already narrows the schema to the declared method.
	// EnrichDeclaration then picks the request method when it fits the input
	// shape, otherwise POST for a body and GET for a query.

	t.Run("should enrich declaration with method from HTTP context", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"prompt": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"prompt": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeJSON,
			nil,
		)
		require.NoError(t, err)

		httpContext := x402http.HTTPRequestContext{
			Method: "POST",
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)

		// Method should be set in info.input
		bodyInput, ok := enrichedExt.Info.Input.(bazaar.BodyInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.MethodPOST, bodyInput.Method)
	})

	t.Run("should create schema with narrow method enum for POST", func(t *testing.T) {
		// Go-specific: Unlike TypeScript, Go's DeclareDiscoveryExtension takes the method as a parameter.
		// This means the schema is already narrow at creation time.
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"data": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"data": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeJSON,
			nil,
		)
		require.NoError(t, err)

		// Schema should already have just ["POST"] at creation time
		methodEnum := extractMethodEnum(t, extension.Schema)
		assert.Equal(t, []string{"POST"}, methodEnum, "Go creates narrow enum at DeclareDiscoveryExtension time")

		// EnrichDeclaration should preserve the narrow enum
		httpContext := x402http.HTTPRequestContext{
			Method: "POST",
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)

		// After enrichment, the schema should still have just POST
		enrichedMethodEnum := extractMethodEnum(t, enrichedExt.Schema)
		assert.Equal(t, []string{"POST"}, enrichedMethodEnum, "Schema method enum should remain narrow after enrichment")
	})

	t.Run("should create schema with narrow method enum for GET", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"query": "search term"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"query": map[string]interface{}{"type": "string"},
				},
			},
			"",
			nil,
		)
		require.NoError(t, err)

		// Schema should already have just ["GET"] at creation time
		methodEnum := extractMethodEnum(t, extension.Schema)
		assert.Equal(t, []string{"GET"}, methodEnum, "Go creates narrow enum at DeclareDiscoveryExtension time")

		httpContext := x402http.HTTPRequestContext{
			Method: "GET",
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)

		// After enrichment, should still be just GET
		enrichedMethodEnum := extractMethodEnum(t, enrichedExt.Schema)
		assert.Equal(t, []string{"GET"}, enrichedMethodEnum, "Schema method enum should remain narrow after enrichment")
	})

	t.Run("should add method to required array if not already present", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"prompt": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"prompt": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeJSON,
			nil,
		)
		require.NoError(t, err)

		httpContext := x402http.HTTPRequestContext{
			Method: "POST",
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)

		required := extractRequiredFields(t, enrichedExt.Schema)

		hasMethod := false
		for _, r := range required {
			if r == "method" {
				hasMethod = true
				break
			}
		}
		assert.True(t, hasMethod, "method should be in required array")
	})

	t.Run("should produce a valid extension after enrichment (GET)", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"query": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"query": map[string]interface{}{"type": "string"},
				},
			},
			"",
			nil,
		)
		require.NoError(t, err)

		httpContext := x402http.HTTPRequestContext{
			Method: "GET",
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)
		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)

		result := bazaar.ValidateDiscoveryExtension(enrichedExt)
		assert.True(t, result.Valid, "enriched GET extension should pass validation: %v", result.Errors)
	})

	t.Run("should produce a valid extension after enrichment (POST)", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"data": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"data": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeJSON,
			nil,
		)
		require.NoError(t, err)

		httpContext := x402http.HTTPRequestContext{
			Method: "POST",
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)
		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)

		result := bazaar.ValidateDiscoveryExtension(enrichedExt)
		assert.True(t, result.Valid, "enriched POST extension should pass validation: %v", result.Errors)
	})

	t.Run("should return unchanged declaration for non-HTTP context", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodPOST,
			map[string]interface{}{"data": "test"},
			bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"data": map[string]interface{}{"type": "string"},
				},
			},
			bazaar.BodyTypeJSON,
			nil,
		)
		require.NoError(t, err)

		// Non-HTTP context
		nonHTTPContext := "not an http context"

		result := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, nonHTTPContext)

		// Should return unchanged
		resultExt, ok := result.(bazaar.DiscoveryExtension)
		require.True(t, ok)
		assert.Equal(t, extension.Info, resultExt.Info)
	})

	t.Run("should not advertise the probe method when it disagrees with the declared input", func(t *testing.T) {
		stringSchema := map[string]interface{}{"type": "string"}
		tests := []struct {
			name     string
			method   interface{}
			input    map[string]interface{}
			bodyType bazaar.BodyType
			probe    string
			expected string
		}{
			{
				name:     "body declaration probed with GET",
				method:   bazaar.MethodPUT,
				input:    map[string]interface{}{"prompt": "hi"},
				bodyType: bazaar.BodyTypeJSON,
				probe:    "GET",
				expected: "POST",
			},
			{
				name:     "query declaration probed with POST",
				method:   bazaar.MethodDELETE,
				input:    map[string]interface{}{"q": "hi"},
				bodyType: "",
				probe:    "POST",
				expected: "GET",
			},
			{
				name:     "body declaration probed with PUT",
				method:   bazaar.MethodPOST,
				input:    map[string]interface{}{"prompt": "hi"},
				bodyType: bazaar.BodyTypeJSON,
				probe:    "PUT",
				expected: "PUT",
			},
			{
				name:     "query declaration probed with DELETE",
				method:   bazaar.MethodGET,
				input:    map[string]interface{}{"q": "hi"},
				bodyType: "",
				probe:    "DELETE",
				expected: "DELETE",
			},
		}

		for _, tt := range tests {
			t.Run(tt.name, func(t *testing.T) {
				properties := map[string]interface{}{}
				for key := range tt.input {
					properties[key] = stringSchema
				}
				extension, err := bazaar.DeclareDiscoveryExtension(
					tt.method,
					tt.input,
					bazaar.JSONSchema{"properties": properties},
					tt.bodyType,
					nil,
				)
				require.NoError(t, err)

				enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, x402http.HTTPRequestContext{
					Method:  tt.probe,
					Path:    "/test",
					Adapter: &mockHTTPAdapterForBazaar{method: tt.probe, path: "/test"},
				})
				enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
				require.True(t, ok)

				switch input := enrichedExt.Info.Input.(type) {
				case bazaar.BodyInput:
					assert.Equal(t, bazaar.BodyMethods(tt.expected), input.Method)
				case bazaar.QueryInput:
					assert.Equal(t, bazaar.QueryParamMethods(tt.expected), input.Method)
				default:
					t.Fatalf("unexpected input type %T", enrichedExt.Info.Input)
				}

				assert.Equal(t, []string{tt.expected}, extractMethodEnum(t, enrichedExt.Schema))
				assert.Equal(t, bazaar.ValidationResult{Valid: true}, bazaar.ValidateDiscoveryExtensionSpec(enrichedExt))
				assert.Equal(t, bazaar.ValidationResult{Valid: true}, bazaar.ValidateDiscoveryExtension(enrichedExt))
			})
		}
	})
}

func declareEmptyGETExtension(t *testing.T) bazaar.DiscoveryExtension {
	t.Helper()
	ext, err := bazaar.DeclareDiscoveryExtension(
		bazaar.MethodGET,
		map[string]interface{}{},
		bazaar.JSONSchema{"properties": map[string]interface{}{}},
		"",
		nil,
	)
	require.NoError(t, err)
	return ext
}

type mockHTTPAdapterForBazaar struct {
	headers map[string]string
	method  string
	path    string
	url     string
	accept  string
	agent   string
}

func (m *mockHTTPAdapterForBazaar) GetHeader(name string) string {
	if m.headers == nil {
		return ""
	}
	return m.headers[name]
}
func (m *mockHTTPAdapterForBazaar) GetMethod() string       { return m.method }
func (m *mockHTTPAdapterForBazaar) GetPath() string         { return m.path }
func (m *mockHTTPAdapterForBazaar) GetURL() string          { return m.url }
func (m *mockHTTPAdapterForBazaar) GetAcceptHeader() string { return m.accept }
func (m *mockHTTPAdapterForBazaar) GetUserAgent() string    { return m.agent }

func TestBazaarDynamicRoutes(t *testing.T) {
	t.Run("should leave static routes unchanged", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"query": "test"},
			bazaar.JSONSchema{"properties": map[string]interface{}{"query": map[string]interface{}{"type": "string"}}},
			"",
			nil,
		)
		require.NoError(t, err)

		httpContext := x402http.HTTPRequestContext{
			Method:       "GET",
			Path:         "/users",
			RoutePattern: "/users",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/users"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		// Static route: enriched should be DiscoveryExtension with empty RouteTemplate
		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok, "should always produce DiscoveryExtension")
		assert.Empty(t, enrichedExt.RouteTemplate, "static route should have empty RouteTemplate")
	})

	t.Run("should produce routeTemplate for dynamic routes", func(t *testing.T) {
		extension := declareEmptyGETExtension(t)

		httpContext := x402http.HTTPRequestContext{
			Method:       "GET",
			Path:         "/users/123",
			RoutePattern: "/users/[userId]",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/users/123"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok, "dynamic route should produce a DiscoveryExtension")
		assert.Equal(t, "/users/:userId", enrichedExt.RouteTemplate)
	})

	t.Run("should extract path params from concrete URL", func(t *testing.T) {
		extension := declareEmptyGETExtension(t)

		httpContext := x402http.HTTPRequestContext{
			Method:       "GET",
			Path:         "/users/123",
			RoutePattern: "/users/[userId]",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/users/123"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)

		queryInput, ok := enrichedExt.Info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		require.NotNil(t, queryInput.PathParams)
		assert.Equal(t, "123", queryInput.PathParams["userId"])
	})

	t.Run("should extract multiple path params", func(t *testing.T) {
		extension := declareEmptyGETExtension(t)

		httpContext := x402http.HTTPRequestContext{
			Method:       "GET",
			Path:         "/users/42/posts/7",
			RoutePattern: "/users/[userId]/posts/[postId]",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/users/42/posts/7"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)
		assert.Equal(t, "/users/:userId/posts/:postId", enrichedExt.RouteTemplate)

		queryInput, ok := enrichedExt.Info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, "42", queryInput.PathParams["userId"])
		assert.Equal(t, "7", queryInput.PathParams["postId"])
	})

	t.Run("should produce routeTemplate for colon-style dynamic routes", func(t *testing.T) {
		extension := declareEmptyGETExtension(t)

		httpContext := x402http.HTTPRequestContext{
			Method:       "GET",
			Path:         "/users/123",
			RoutePattern: "/users/:userId",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/users/123"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok, "colon-param dynamic route should produce a DiscoveryExtension")
		assert.Equal(t, "/users/:userId", enrichedExt.RouteTemplate)
	})

	t.Run("should extract path params from colon-style pattern", func(t *testing.T) {
		extension := declareEmptyGETExtension(t)

		httpContext := x402http.HTTPRequestContext{
			Method:       "GET",
			Path:         "/users/42/posts/7",
			RoutePattern: "/users/:userId/posts/:postId",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/users/42/posts/7"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)
		assert.Equal(t, "/users/:userId/posts/:postId", enrichedExt.RouteTemplate)

		queryInput, ok := enrichedExt.Info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, "42", queryInput.PathParams["userId"])
		assert.Equal(t, "7", queryInput.PathParams["postId"])
	})

	t.Run("should handle mixed [param] and :param patterns", func(t *testing.T) {
		extension := declareEmptyGETExtension(t)

		httpContext := x402http.HTTPRequestContext{
			Method:       "GET",
			Path:         "/users/42/posts/7",
			RoutePattern: "/users/[userId]/posts/:postId",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/users/42/posts/7"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)
		assert.Equal(t, "/users/:userId/posts/:postId", enrichedExt.RouteTemplate)

		queryInput, ok := enrichedExt.Info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, "42", queryInput.PathParams["userId"])
		assert.Equal(t, "7", queryInput.PathParams["postId"])
	})

	t.Run("should auto-convert wildcard * to :varN for discovery", func(t *testing.T) {
		extension := declareEmptyGETExtension(t)

		httpContext := x402http.HTTPRequestContext{
			Method:       "GET",
			Path:         "/weather/san-francisco",
			RoutePattern: "/weather/*",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/weather/san-francisco"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)
		assert.Equal(t, "/weather/:var1", enrichedExt.RouteTemplate)

		queryInput, ok := enrichedExt.Info.Input.(bazaar.QueryInput)
		require.True(t, ok)
		assert.Equal(t, "san-francisco", queryInput.PathParams["var1"])
	})

	t.Run("should auto-convert multiple wildcards to :var1 :var2 etc", func(t *testing.T) {
		extension := declareEmptyGETExtension(t)

		httpContext := x402http.HTTPRequestContext{
			Method:       "GET",
			Path:         "/api/users/42/posts/7",
			RoutePattern: "/api/*/*/posts/*",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/api/users/42/posts/7"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)
		assert.Equal(t, "/api/:var1/:var2/posts/:var3", enrichedExt.RouteTemplate)
	})

	t.Run("should use concrete URL for static routes", func(t *testing.T) {
		extension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"query": "test"},
			bazaar.JSONSchema{"properties": map[string]interface{}{"query": map[string]interface{}{"type": "string"}}},
			"",
			nil,
		)
		require.NoError(t, err)

		extensionJSON, err := json.Marshal(map[string]interface{}{
			"x402Version": 2,
			"scheme":      "exact",
			"network":     "eip155:8453",
			"payload":     map[string]interface{}{},
			"accepted":    map[string]interface{}{"scheme": "exact", "network": "eip155:8453"},
			"resource":    map[string]interface{}{"url": "http://example.com/search?q=test"},
			"extensions": map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		})
		require.NoError(t, err)

		var payload x402.PaymentPayload
		require.NoError(t, json.Unmarshal(extensionJSON, &payload))

		payloadJSON, err := json.Marshal(payload)
		require.NoError(t, err)

		discovered, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadJSON, nil, false)
		require.NoError(t, err)
		require.NotNil(t, discovered)
		assert.Equal(t, "http://example.com/search", discovered.ResourceURL)
		assert.Empty(t, discovered.RouteTemplate)
	})
}

// ===== MCP Discovery Extension Tests =====

func TestDeclareMcpDiscoveryExtension(t *testing.T) {
	t.Run("should create a valid MCP extension with full config", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "weather_lookup",
			Description: "Look up weather for a city",
			Transport:   bazaar.TransportStreamableHTTP,
			InputSchema: map[string]interface{}{
				"type": "object",
				"properties": map[string]interface{}{
					"city": map[string]interface{}{"type": "string"},
				},
				"required": []string{"city"},
			},
			Example: map[string]interface{}{"city": "San Francisco"},
			Output: &bazaar.OutputConfig{
				Example: map[string]interface{}{"temperature": 72, "unit": "F"},
			},
		})

		require.NoError(t, err)
		assert.NotNil(t, extension.Info)
		assert.NotNil(t, extension.Schema)

		mcpInput, ok := extension.Info.Input.(bazaar.McpInput)
		require.True(t, ok, "Expected McpInput type")
		assert.Equal(t, "mcp", mcpInput.Type)
		assert.Equal(t, "weather_lookup", mcpInput.ToolName)
		assert.Equal(t, "Look up weather for a city", mcpInput.Description)
		assert.Equal(t, bazaar.TransportStreamableHTTP, mcpInput.Transport)
		assert.NotNil(t, mcpInput.InputSchema)
		assert.NotNil(t, mcpInput.Example)

		assert.NotNil(t, extension.Info.Output)
		assert.Equal(t, "json", extension.Info.Output.Type)
	})

	t.Run("should create a valid MCP extension with minimal config", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName: "simple_tool",
			InputSchema: map[string]interface{}{
				"type":       "object",
				"properties": map[string]interface{}{},
			},
		})

		require.NoError(t, err)

		mcpInput, ok := extension.Info.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, "mcp", mcpInput.Type)
		assert.Equal(t, "simple_tool", mcpInput.ToolName)
		assert.Empty(t, mcpInput.Description)
		assert.Empty(t, mcpInput.Transport)
		assert.Nil(t, mcpInput.Example)
		assert.Nil(t, extension.Info.Output)
	})

	t.Run("should return error when toolName is missing", func(t *testing.T) {
		_, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			InputSchema: map[string]interface{}{"type": "object"},
		})

		assert.Error(t, err)
		assert.Contains(t, err.Error(), "toolName is required")
	})

	t.Run("should return error when inputSchema is missing", func(t *testing.T) {
		_, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName: "my_tool",
		})

		assert.Error(t, err)
		assert.Contains(t, err.Error(), "inputSchema is required")
	})

	t.Run("should return error when toolName is whitespace-only", func(t *testing.T) {
		_, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "   ",
			InputSchema: map[string]interface{}{"type": "object"},
		})

		assert.Error(t, err)
		assert.Contains(t, err.Error(), "toolName is required")
	})

	t.Run("should support SSE transport", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:  "sse_tool",
			Transport: bazaar.TransportSSE,
			InputSchema: map[string]interface{}{
				"type":       "object",
				"properties": map[string]interface{}{},
			},
		})

		require.NoError(t, err)

		mcpInput, ok := extension.Info.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.TransportSSE, mcpInput.Transport)
	})

	t.Run("should accept an arbitrary transport value without error", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:  "custom_transport_tool",
			Transport: bazaar.McpTransport("custom-protocol"),
			InputSchema: map[string]interface{}{
				"type":       "object",
				"properties": map[string]interface{}{},
			},
		})

		// Declaration succeeds since transport is not validated at declaration time
		require.NoError(t, err)

		mcpInput, ok := extension.Info.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.McpTransport("custom-protocol"), mcpInput.Transport)

		// Custom transports should pass both declaration and schema validation
		result := bazaar.ValidateDiscoveryExtension(extension)
		assert.True(t, result.Valid, "Custom transport should pass schema validation")
	})

	t.Run("should support streamable-http transport", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:  "streamable_tool",
			Transport: bazaar.TransportStreamableHTTP,
			InputSchema: map[string]interface{}{
				"type":       "object",
				"properties": map[string]interface{}{},
			},
		})

		require.NoError(t, err)

		mcpInput, ok := extension.Info.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, bazaar.TransportStreamableHTTP, mcpInput.Transport)
	})
}

func TestValidateDiscoveryExtension_MCP(t *testing.T) {
	t.Run("should validate a correct MCP extension", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "weather_lookup",
			Description: "Look up weather",
			InputSchema: map[string]interface{}{
				"type":       "object",
				"properties": map[string]interface{}{"city": map[string]interface{}{"type": "string"}},
			},
		})
		require.NoError(t, err)

		result := bazaar.ValidateDiscoveryExtension(extension)
		assert.True(t, result.Valid, "MCP extension should be valid: %v", result.Errors)
	})

	t.Run("should validate a minimal MCP extension", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "minimal_tool",
			InputSchema: map[string]interface{}{"type": "object"},
		})
		require.NoError(t, err)

		result := bazaar.ValidateDiscoveryExtension(extension)
		assert.True(t, result.Valid, "Minimal MCP extension should be valid: %v", result.Errors)
	})

	t.Run("should validate MCP extension with output", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "output_tool",
			InputSchema: map[string]interface{}{"type": "object"},
			Output: &bazaar.OutputConfig{
				Example: map[string]interface{}{"result": "ok"},
			},
		})
		require.NoError(t, err)

		result := bazaar.ValidateDiscoveryExtension(extension)
		assert.True(t, result.Valid, "MCP extension with output should be valid: %v", result.Errors)
	})

	t.Run("should reject MCP extension with wrong type in info", func(t *testing.T) {
		// Manually construct an extension where info.input.type != "mcp"
		// but schema requires const: "mcp"
		extension := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.McpInput{
					Type:        "http", // wrong type
					ToolName:    "bad_tool",
					InputSchema: map[string]interface{}{"type": "object"},
				},
			},
			Schema: bazaar.JSONSchema{
				"$schema": "https://json-schema.org/draft/2020-12/schema",
				"type":    "object",
				"properties": map[string]interface{}{
					"input": map[string]interface{}{
						"type": "object",
						"properties": map[string]interface{}{
							"type": map[string]interface{}{
								"type":  "string",
								"const": "mcp",
							},
							"toolName": map[string]interface{}{
								"type": "string",
							},
							"inputSchema": map[string]interface{}{
								"type": "object",
							},
						},
						"required":             []string{"type", "toolName", "inputSchema"},
						"additionalProperties": false,
					},
				},
				"required": []string{"input"},
			},
		}

		result := bazaar.ValidateDiscoveryExtension(extension)
		assert.False(t, result.Valid, "Extension with wrong type should fail validation")
	})

	t.Run("should reject MCP extension missing toolName in info", func(t *testing.T) {
		// Manually construct an extension where info is missing toolName
		extension := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.McpInput{
					Type:        "mcp",
					ToolName:    "", // missing
					InputSchema: map[string]interface{}{"type": "object"},
				},
			},
			Schema: bazaar.JSONSchema{
				"$schema": "https://json-schema.org/draft/2020-12/schema",
				"type":    "object",
				"properties": map[string]interface{}{
					"input": map[string]interface{}{
						"type": "object",
						"properties": map[string]interface{}{
							"type": map[string]interface{}{
								"type":  "string",
								"const": "mcp",
							},
							"toolName": map[string]interface{}{
								"type":      "string",
								"minLength": 1,
							},
							"inputSchema": map[string]interface{}{
								"type": "object",
							},
						},
						"required":             []string{"type", "toolName", "inputSchema"},
						"additionalProperties": false,
					},
				},
				"required": []string{"input"},
			},
		}

		result := bazaar.ValidateDiscoveryExtension(extension)
		assert.False(t, result.Valid, "Extension with empty toolName should fail validation when schema has minLength")
	})
}

func TestDiscoveryInfoUnmarshalJSON_MCP(t *testing.T) {
	t.Run("should unmarshal MCP discovery info correctly", func(t *testing.T) {
		// Create an MCP extension, marshal to JSON, unmarshal back
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "round_trip_tool",
			Description: "Tests JSON round-trip",
			Transport:   bazaar.TransportStreamableHTTP,
			InputSchema: map[string]interface{}{
				"type": "object",
				"properties": map[string]interface{}{
					"query": map[string]interface{}{"type": "string"},
				},
			},
			Example: map[string]interface{}{"query": "test"},
		})
		require.NoError(t, err)

		// Marshal to JSON
		jsonBytes, err := json.Marshal(extension)
		require.NoError(t, err)

		// Unmarshal back
		var roundTripped bazaar.DiscoveryExtension
		err = json.Unmarshal(jsonBytes, &roundTripped)
		require.NoError(t, err)

		// Should preserve McpInput type
		mcpInput, ok := roundTripped.Info.Input.(bazaar.McpInput)
		require.True(t, ok, "Expected McpInput after round-trip, got %T", roundTripped.Info.Input)
		assert.Equal(t, "mcp", mcpInput.Type)
		assert.Equal(t, "round_trip_tool", mcpInput.ToolName)
		assert.Equal(t, "Tests JSON round-trip", mcpInput.Description)
		assert.Equal(t, bazaar.TransportStreamableHTTP, mcpInput.Transport)
	})

	t.Run("should distinguish MCP from HTTP in mixed JSON", func(t *testing.T) {
		// HTTP extension
		httpExtension, err := bazaar.DeclareDiscoveryExtension(
			bazaar.MethodGET,
			map[string]interface{}{"q": "test"},
			bazaar.JSONSchema{"properties": map[string]interface{}{"q": map[string]interface{}{"type": "string"}}},
			"",
			nil,
		)
		require.NoError(t, err)

		// MCP extension
		mcpExtension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "mcp_tool",
			InputSchema: map[string]interface{}{"type": "object"},
		})
		require.NoError(t, err)

		// Marshal both
		httpJSON, _ := json.Marshal(httpExtension)
		mcpJSON, _ := json.Marshal(mcpExtension)

		// Unmarshal both
		var httpResult bazaar.DiscoveryExtension
		var mcpResult bazaar.DiscoveryExtension
		require.NoError(t, json.Unmarshal(httpJSON, &httpResult))
		require.NoError(t, json.Unmarshal(mcpJSON, &mcpResult))

		_, isQuery := httpResult.Info.Input.(bazaar.QueryInput)
		assert.True(t, isQuery, "HTTP extension should unmarshal to QueryInput")

		_, isMcp := mcpResult.Info.Input.(bazaar.McpInput)
		assert.True(t, isMcp, "MCP extension should unmarshal to McpInput")
	})
}

func TestExtractDiscoveredResourceFromPaymentPayload_MCP(t *testing.T) {
	t.Run("should extract MCP info from v2 PaymentPayload", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "search_tool",
			Description: "Search the database",
			Transport:   bazaar.TransportStreamableHTTP,
			InputSchema: map[string]interface{}{
				"type": "object",
				"properties": map[string]interface{}{
					"query": map[string]interface{}{"type": "string"},
				},
				"required": []string{"query"},
			},
		})
		require.NoError(t, err)

		requirements := x402.PaymentRequirements{
			Scheme:  "exact",
			Network: "eip155:8453",
		}

		paymentPayload := x402.PaymentPayload{
			X402Version: 2,
			Accepted:    requirements,
			Payload:     map[string]interface{}{},
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/mcp",
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		}

		payloadBytes, _ := json.Marshal(paymentPayload)
		requirementsBytes, _ := json.Marshal(requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		assert.Equal(t, "https://api.example.com/mcp", info.ResourceURL)
		assert.Equal(t, 2, info.X402Version)
		assert.Equal(t, "search_tool", info.ToolName)
		assert.Empty(t, info.Method, "MCP resources should have empty Method")

		mcpInput, ok := info.DiscoveryInfo.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, "mcp", mcpInput.Type)
		assert.Equal(t, "search_tool", mcpInput.ToolName)
	})

	t.Run("should extract MCP resource when method is empty", func(t *testing.T) {
		extension := map[string]interface{}{
			"info": map[string]interface{}{
				"input": map[string]interface{}{
					"type":        "mcp",
					"method":      "",
					"toolName":    "search_tool",
					"inputSchema": map[string]interface{}{"type": "object"},
				},
			},
			"schema": map[string]interface{}{},
		}

		requirements := x402.PaymentRequirements{
			Scheme:  "exact",
			Network: "eip155:8453",
		}

		paymentPayload := x402.PaymentPayload{
			X402Version: 2,
			Accepted:    requirements,
			Payload:     map[string]interface{}{},
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/mcp",
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		}

		payloadBytes, _ := json.Marshal(paymentPayload)
		requirementsBytes, _ := json.Marshal(requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, false)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "search_tool", info.ToolName)
		assert.Empty(t, info.Method)
	})

	t.Run("should recover MCP fields when deserialized as query input", func(t *testing.T) {
		// Missing input.type causes default QueryInput decoding in DiscoveryInfo.UnmarshalJSON.
		// The extractor should recover MCP fields from raw payload input.
		extension := map[string]interface{}{
			"info": map[string]interface{}{
				"input": map[string]interface{}{
					"toolName":    "query_fallback_tool",
					"transport":   "sse",
					"inputSchema": map[string]interface{}{"type": "object"},
				},
			},
			"schema": map[string]interface{}{},
		}

		requirements := x402.PaymentRequirements{
			Scheme:  "exact",
			Network: "eip155:8453",
		}

		paymentPayload := x402.PaymentPayload{
			X402Version: 2,
			Accepted:    requirements,
			Payload:     map[string]interface{}{},
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/mcp",
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		}

		payloadBytes, _ := json.Marshal(paymentPayload)
		requirementsBytes, _ := json.Marshal(requirements)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, requirementsBytes, false)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "query_fallback_tool", info.ToolName)
		assert.Empty(t, info.Method)

		mcpInput, ok := info.DiscoveryInfo.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, "query_fallback_tool", mcpInput.ToolName)
		assert.Equal(t, bazaar.TransportSSE, mcpInput.Transport)
	})
}

func TestExtractDiscoveredResourceFromPaymentRequired_MCP(t *testing.T) {
	t.Run("should extract MCP info from v2 PaymentRequired", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "lookup_tool",
			Description: "Lookup data",
			InputSchema: map[string]interface{}{
				"type": "object",
				"properties": map[string]interface{}{
					"id": map[string]interface{}{"type": "string"},
				},
			},
		})
		require.NoError(t, err)

		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL:         "https://api.example.com/mcp",
				Description: "MCP endpoint",
				MimeType:    "application/json",
			},
			Accepts: []x402.PaymentRequirements{
				{Scheme: "exact", Network: "eip155:8453"},
			},
			Extensions: map[string]interface{}{
				"bazaar": extension,
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)

		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		assert.Equal(t, "https://api.example.com/mcp", info.ResourceURL)
		assert.Equal(t, 2, info.X402Version)
		assert.Equal(t, "lookup_tool", info.ToolName)
		assert.Empty(t, info.Method)

		mcpInput, ok := info.DiscoveryInfo.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, "mcp", mcpInput.Type)
		assert.Equal(t, "lookup_tool", mcpInput.ToolName)
	})

	t.Run("should extract MCP info from payment required when method is empty", func(t *testing.T) {
		extension := map[string]interface{}{
			"info": map[string]interface{}{
				"input": map[string]interface{}{
					"type":        "mcp",
					"method":      "",
					"toolName":    "lookup_tool",
					"inputSchema": map[string]interface{}{"type": "object"},
				},
			},
			"schema": map[string]interface{}{},
		}

		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/mcp",
			},
			Accepts: []x402.PaymentRequirements{
				{Scheme: "exact", Network: "eip155:8453"},
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)
		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, false)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "lookup_tool", info.ToolName)
		assert.Empty(t, info.Method)
	})

	t.Run("should recover MCP fields in payment required when deserialized as query input", func(t *testing.T) {
		extension := map[string]interface{}{
			"info": map[string]interface{}{
				"input": map[string]interface{}{
					"toolName":    "query_fallback_lookup_tool",
					"transport":   "streamable-http",
					"inputSchema": map[string]interface{}{"type": "object"},
				},
			},
			"schema": map[string]interface{}{},
		}

		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL: "https://api.example.com/mcp",
			},
			Accepts: []x402.PaymentRequirements{
				{Scheme: "exact", Network: "eip155:8453"},
			},
			Extensions: map[string]interface{}{
				bazaar.BAZAAR.Key(): extension,
			},
		}

		paymentRequiredBytes, _ := json.Marshal(paymentRequired)
		info, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(paymentRequiredBytes, false)
		require.NoError(t, err)
		require.NotNil(t, info)
		assert.Equal(t, "query_fallback_lookup_tool", info.ToolName)
		assert.Empty(t, info.Method)

		mcpInput, ok := info.DiscoveryInfo.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, "query_fallback_lookup_tool", mcpInput.ToolName)
		assert.Equal(t, bazaar.TransportStreamableHTTP, mcpInput.Transport)
	})
}

func TestBazaarResourceServerExtension_MCP(t *testing.T) {
	t.Run("should pass MCP extension through unchanged", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "passthrough_tool",
			Description: "Should not be modified by EnrichDeclaration",
			Transport:   bazaar.TransportStreamableHTTP,
			InputSchema: map[string]interface{}{
				"type":       "object",
				"properties": map[string]interface{}{"x": map[string]interface{}{"type": "number"}},
			},
		})
		require.NoError(t, err)

		httpContext := x402http.HTTPRequestContext{
			Method:       "POST",
			Path:         "/mcp/tool",
			RoutePattern: "/mcp/tool",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/mcp/tool"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		// Should be returned unchanged (same object)
		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)

		mcpInput, ok := enrichedExt.Info.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, "passthrough_tool", mcpInput.ToolName)
		assert.Equal(t, "Should not be modified by EnrichDeclaration", mcpInput.Description)
		assert.Empty(t, enrichedExt.RouteTemplate, "MCP should not get a routeTemplate")
	})

	t.Run("should pass MCP extension through even with dynamic route context", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "dynamic_context_tool",
			InputSchema: map[string]interface{}{"type": "object"},
		})
		require.NoError(t, err)

		// Even with a dynamic route pattern, MCP should be unchanged
		httpContext := x402http.HTTPRequestContext{
			Method:       "POST",
			Path:         "/mcp/tools/123",
			RoutePattern: "/mcp/tools/[toolId]",
			Adapter:      &mockHTTPAdapterForBazaar{path: "/mcp/tools/123"},
		}

		enriched := bazaar.BazaarResourceServerExtension.EnrichDeclaration(extension, httpContext)

		enrichedExt, ok := enriched.(bazaar.DiscoveryExtension)
		require.True(t, ok)

		_, isMcp := enrichedExt.Info.Input.(bazaar.McpInput)
		assert.True(t, isMcp, "Should still be McpInput after enrichment")
		assert.Empty(t, enrichedExt.RouteTemplate, "MCP should not get a routeTemplate even with dynamic route")
	})
}

func TestExtractDiscoveryInfoFromExtension_MCP(t *testing.T) {
	t.Run("should extract info from MCP extension with validation", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "extract_tool",
			Description: "For extraction test",
			InputSchema: map[string]interface{}{
				"type": "object",
				"properties": map[string]interface{}{
					"param": map[string]interface{}{"type": "string"},
				},
			},
		})
		require.NoError(t, err)

		info, err := bazaar.ExtractDiscoveryInfoFromExtension(extension, true)
		require.NoError(t, err)
		require.NotNil(t, info)

		mcpInput, ok := info.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, "extract_tool", mcpInput.ToolName)
	})

	t.Run("should extract info from MCP extension without validation", func(t *testing.T) {
		extension, err := bazaar.DeclareMcpDiscoveryExtension(bazaar.DeclareMcpDiscoveryConfig{
			ToolName:    "novalidate_tool",
			InputSchema: map[string]interface{}{"type": "object"},
		})
		require.NoError(t, err)

		info, err := bazaar.ExtractDiscoveryInfoFromExtension(extension, false)
		require.NoError(t, err)
		require.NotNil(t, info)

		mcpInput, ok := info.Input.(bazaar.McpInput)
		require.True(t, ok)
		assert.Equal(t, "novalidate_tool", mcpInput.ToolName)
	})
}

// TestDynamicRoutesCatalogConsolidation verifies that two requests to the same
// parameterized route produce the same canonical ResourceURL, so a catalog keyed by ResourceURL
// contains exactly one entry regardless of how many distinct concrete parameter values arrive.
func TestDynamicRoutesCatalogConsolidation(t *testing.T) {
	extension := declareEmptyGETExtension(t)

	makePayloadJSON := func(userID string) []byte {
		enrichedExt := map[string]interface{}{
			"info":          extension.Info,
			"schema":        extension.Schema,
			"routeTemplate": "/users/:userId",
		}
		b, err := json.Marshal(map[string]interface{}{
			"x402Version": 2,
			"scheme":      "exact",
			"network":     "eip155:8453",
			"payload":     map[string]interface{}{},
			"accepted":    map[string]interface{}{"scheme": "exact", "network": "eip155:8453"},
			"resource":    map[string]interface{}{"url": "http://api.example.com/users/" + userID},
			"extensions": map[string]interface{}{
				bazaar.BAZAAR.Key(): enrichedExt,
			},
		})
		require.NoError(t, err)
		return b
	}

	// First request: /users/123
	discovered1, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(makePayloadJSON("123"), nil, false)
	require.NoError(t, err)
	require.NotNil(t, discovered1)

	// Second request: /users/456 — different concrete ID, same route
	discovered2, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(makePayloadJSON("456"), nil, false)
	require.NoError(t, err)
	require.NotNil(t, discovered2)

	// Both must produce the same canonical URL so catalog sees a single entry
	assert.Equal(t, "http://api.example.com/users/:userId", discovered1.ResourceURL)
	assert.Equal(t, "http://api.example.com/users/:userId", discovered2.ResourceURL)
	assert.Equal(t, discovered1.ResourceURL, discovered2.ResourceURL,
		"requests to the same parameterized route should consolidate to one catalog entry")
}

func TestExtractDiscoveredResource_ServiceMetadata(t *testing.T) {
	declared, _ := bazaar.DeclareDiscoveryExtension(
		bazaar.MethodGET,
		map[string]interface{}{"city": "NYC"},
		bazaar.JSONSchema{
			"properties": map[string]interface{}{
				"city": map[string]interface{}{"type": "string"},
			},
		},
		"",
		nil,
	)

	build := func(resource *x402.ResourceInfo) []byte {
		payload := x402.PaymentPayload{
			X402Version: 2,
			Accepted:    x402.PaymentRequirements{Scheme: "exact", Network: "eip155:8453"},
			Payload:     map[string]interface{}{},
			Resource:    resource,
			Extensions:  map[string]interface{}{bazaar.BAZAAR.Key(): declared},
		}
		b, _ := json.Marshal(payload)
		return b
	}

	t.Run("surfaces sanitized serviceName / tags / iconUrl from PaymentPayload", func(t *testing.T) {
		bytes := build(&x402.ResourceInfo{
			URL:         "https://api.example.com/weather",
			Description: "Weather API",
			MimeType:    "application/json",
			ServiceName: "Example Weather",
			Tags:        []string{"weather", "forecast"},
			IconUrl:     "https://api.example.com/icon.png",
		})
		discovered, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(bytes, nil, false)
		require.NoError(t, err)
		require.NotNil(t, discovered)
		assert.Equal(t, "Example Weather", discovered.ServiceName)
		assert.Equal(t, []string{"weather", "forecast"}, discovered.Tags)
		assert.Equal(t, "https://api.example.com/icon.png", discovered.IconUrl)
	})

	t.Run("soft-drops invalid metadata fields independently from PaymentPayload", func(t *testing.T) {
		bytes := build(&x402.ResourceInfo{
			URL:         "https://api.example.com/weather",
			ServiceName: strings.Repeat("a", 33),
			Tags:        []string{"weather", "", "forecast"},
			IconUrl:     "http://localhost/icon.png",
		})
		discovered, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(bytes, nil, false)
		require.NoError(t, err)
		require.NotNil(t, discovered)
		assert.Equal(t, "", discovered.ServiceName)
		assert.Equal(t, []string{"weather", "forecast"}, discovered.Tags)
		assert.Equal(t, "", discovered.IconUrl)
	})

	t.Run("surfaces sanitized metadata from PaymentRequired", func(t *testing.T) {
		paymentRequired := x402.PaymentRequired{
			X402Version: 2,
			Resource: &x402.ResourceInfo{
				URL:         "https://api.example.com/weather",
				ServiceName: "Example Weather",
				Tags:        []string{"weather"},
				IconUrl:     "https://api.example.com/icon.png",
			},
			Accepts:    []x402.PaymentRequirements{{Scheme: "exact", Network: "eip155:8453"}},
			Extensions: map[string]interface{}{bazaar.BAZAAR.Key(): declared},
		}
		b, _ := json.Marshal(paymentRequired)
		discovered, err := bazaar.ExtractDiscoveredResourceFromPaymentRequired(b, false)
		require.NoError(t, err)
		require.NotNil(t, discovered)
		assert.Equal(t, "Example Weather", discovered.ServiceName)
		assert.Equal(t, []string{"weather"}, discovered.Tags)
		assert.Equal(t, "https://api.example.com/icon.png", discovered.IconUrl)
	})
}

// TestValidateDiscoveryExtension_SSRF reproduces CWE-918: a client-controlled schema `$ref`/`$id`
// must never be dereferenced. gojsonschema's default loader resolves any unregistered `$ref` via
// an outbound HTTP request or a filesystem read during schema compilation, before the instance is
// ever checked. Since `schema` arrives in the client's payment payload, this is a real SSRF /
// local file disclosure vector.
func TestValidateDiscoveryExtension_SSRF(t *testing.T) {
	t.Run("rejects a $ref over http without dereferencing it", func(t *testing.T) {
		var hits int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			atomic.AddInt32(&hits, 1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"type": "object"}`))
		}))
		defer server.Close()

		extension := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.QueryInput{Type: "http", Method: bazaar.MethodGET},
			},
			Schema: bazaar.JSONSchema{"$ref": server.URL + "/attacker-schema.json"},
		}

		result := bazaar.ValidateDiscoveryExtension(extension)

		assert.Equal(t, int32(0), atomic.LoadInt32(&hits),
			"an attacker-controlled $ref must never cause an outbound HTTP request (CWE-918 SSRF)")
		assert.False(t, result.Valid, "schema with an external $ref must be rejected")
	})

	t.Run("rejects a $ref via file:// URI without reading the file", func(t *testing.T) {
		dir := t.TempDir()
		secretPath := filepath.Join(dir, "attacker-schema.json")
		require.NoError(t, os.WriteFile(secretPath, []byte(`{"type": "object"}`), 0o600))

		extension := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.QueryInput{Type: "http", Method: bazaar.MethodGET},
			},
			Schema: bazaar.JSONSchema{"$ref": "file://" + secretPath},
		}

		result := bazaar.ValidateDiscoveryExtension(extension)

		assert.False(t, result.Valid, "schema with a file:// $ref must be rejected")
	})

	t.Run("rejects a $ref nested inside schema properties", func(t *testing.T) {
		var hits int32
		server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			atomic.AddInt32(&hits, 1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = w.Write([]byte(`{"type": "object"}`))
		}))
		defer server.Close()

		extension := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.QueryInput{Type: "http", Method: bazaar.MethodGET},
			},
			Schema: bazaar.JSONSchema{
				"properties": map[string]interface{}{
					"input": map[string]interface{}{"$ref": server.URL + "/attacker-schema.json"},
				},
			},
		}

		result := bazaar.ValidateDiscoveryExtension(extension)

		assert.Equal(t, int32(0), atomic.LoadInt32(&hits), "nested $ref must not be dereferenced")
		assert.False(t, result.Valid)
	})

	t.Run("rejects an external $id", func(t *testing.T) {
		extension := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.QueryInput{Type: "http", Method: bazaar.MethodGET},
			},
			Schema: bazaar.JSONSchema{"$id": "https://evil.example.com/schema.json", "type": "object"},
		}

		result := bazaar.ValidateDiscoveryExtension(extension)

		assert.False(t, result.Valid, "schema with an external $id must be rejected")
	})

	t.Run("still validates schemas with only local fragment refs", func(t *testing.T) {
		extension := bazaar.DiscoveryExtension{
			Info: bazaar.DiscoveryInfo{
				Input: bazaar.QueryInput{Type: "http", Method: bazaar.MethodGET},
			},
			Schema: bazaar.JSONSchema{
				"$ref": "#/definitions/root",
				"definitions": map[string]interface{}{
					"root": map[string]interface{}{"type": "object"},
				},
			},
		}

		result := bazaar.ValidateDiscoveryExtension(extension)

		assert.True(t, result.Valid, "local fragment $ref should still validate: %v", result.Errors)
	})
}

// TestExtractDiscoveredResourceFromPaymentPayload_SSRF matches the real attack path: a client's
// paymentPayload with a malicious extensions.bazaar.schema, processed via
// ExtractDiscoveredResourceFromPaymentPayload(validate=true) the way a facilitator's
// OnAfterVerify hook does.
func TestExtractDiscoveredResourceFromPaymentPayload_SSRF(t *testing.T) {
	var hits int32
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		atomic.AddInt32(&hits, 1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"type": "object"}`))
	}))
	defer server.Close()

	extension := bazaar.DiscoveryExtension{
		Info: bazaar.DiscoveryInfo{
			Input: bazaar.QueryInput{Type: "http", Method: bazaar.MethodGET},
		},
		Schema: bazaar.JSONSchema{"$ref": server.URL + "/attacker-schema.json"},
	}

	payload := x402.PaymentPayload{
		X402Version: 2,
		Accepted:    x402.PaymentRequirements{Scheme: "exact", Network: "eip155:84532"},
		Payload:     map[string]interface{}{},
		Resource:    &x402.ResourceInfo{URL: "http://api.example.com/weather"},
		Extensions:  map[string]interface{}{bazaar.BAZAAR.Key(): extension},
	}
	payloadBytes, err := json.Marshal(payload)
	require.NoError(t, err)

	discovered, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(payloadBytes, nil, true)

	assert.Equal(t, int32(0), atomic.LoadInt32(&hits),
		"an attacker-controlled $ref in extensions.bazaar.schema must never cause the facilitator "+
			"to make an outbound HTTP request (CWE-918 SSRF)")
	assert.Error(t, err,
		"a schema containing an external $ref should fail validation, not silently succeed")
	assert.Nil(t, discovered)
}
