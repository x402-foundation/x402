package main

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/ethereum/go-ethereum"
	"github.com/ethereum/go-ethereum/accounts/abi"
	"github.com/ethereum/go-ethereum/common"
	"github.com/ethereum/go-ethereum/common/hexutil"
	"github.com/ethereum/go-ethereum/common/math"
	"github.com/ethereum/go-ethereum/core/types"
	"github.com/ethereum/go-ethereum/crypto"
	"github.com/ethereum/go-ethereum/ethclient"
	"github.com/ethereum/go-ethereum/signer/core/apitypes"
	solana "github.com/gagliardetto/solana-go"
	"github.com/gagliardetto/solana-go/rpc"
	"github.com/gin-gonic/gin"
	"github.com/make-software/casper-go-sdk/v2/types/keypair"
	x402 "github.com/x402-foundation/x402/go/v2"
	"github.com/x402-foundation/x402/go/v2/extensions/bazaar"
	"github.com/x402-foundation/x402/go/v2/extensions/eip2612gassponsor"
	"github.com/x402-foundation/x402/go/v2/extensions/erc20approvalgassponsor"
	exttypes "github.com/x402-foundation/x402/go/v2/extensions/types"
	exactcanton "github.com/x402-foundation/x402/go/v2/mechanisms/canton/exact/facilitator"
	cantonledger "github.com/x402-foundation/x402/go/v2/mechanisms/canton/ledger"
	exactcasper "github.com/x402-foundation/x402/go/v2/mechanisms/casper/exact/facilitator"
	evmmech "github.com/x402-foundation/x402/go/v2/mechanisms/evm"
	authcapturefacilitator "github.com/x402-foundation/x402/go/v2/mechanisms/evm/auth-capture/facilitator"
	"github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement"
	batchedevm "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/facilitator"
	channelstorage "github.com/x402-foundation/x402/go/v2/mechanisms/evm/batch-settlement/storage"
	exactevm "github.com/x402-foundation/x402/go/v2/mechanisms/evm/exact/facilitator"
	exactevmv1 "github.com/x402-foundation/x402/go/v2/mechanisms/evm/exact/v1/facilitator"
	uptoevm "github.com/x402-foundation/x402/go/v2/mechanisms/evm/upto/facilitator"
	svmmech "github.com/x402-foundation/x402/go/v2/mechanisms/svm"
	batchsvmfac "github.com/x402-foundation/x402/go/v2/mechanisms/svm/batch-settlement/facilitator"
	svm "github.com/x402-foundation/x402/go/v2/mechanisms/svm/exact/facilitator"
	svmv1 "github.com/x402-foundation/x402/go/v2/mechanisms/svm/exact/v1/facilitator"
	uptosvm "github.com/x402-foundation/x402/go/v2/mechanisms/svm/upto/facilitator"
	cantonsigners "github.com/x402-foundation/x402/go/v2/signers/canton"
	caspersigners "github.com/x402-foundation/x402/go/v2/signers/casper"
	x402types "github.com/x402-foundation/x402/go/v2/types"
)

const (
	DefaultPort = "4022"
)

// Request/Response types
type VerifyRequest struct {
	X402Version         int             `json:"x402Version"`
	PaymentPayload      json.RawMessage `json:"paymentPayload"`
	PaymentRequirements json.RawMessage `json:"paymentRequirements"`
}

type SettleRequest struct {
	X402Version         int             `json:"x402Version"`
	PaymentPayload      json.RawMessage `json:"paymentPayload"`
	PaymentRequirements json.RawMessage `json:"paymentRequirements"`
}

// Real EVM signer for facilitator using ethclient
type realFacilitatorEvmSigner struct {
	privateKey *ecdsa.PrivateKey
	address    common.Address
	client     *ethclient.Client
	chainID    *big.Int
	nonceMu    sync.Mutex
	nextNonce  uint64
	nonceInit  bool
}

func newRealFacilitatorEvmSigner(privateKeyHex string, rpcURL string) (*realFacilitatorEvmSigner, error) {
	// Remove 0x prefix if present
	privateKeyHex = strings.TrimPrefix(privateKeyHex, "0x")

	privateKey, err := crypto.HexToECDSA(privateKeyHex)
	if err != nil {
		return nil, fmt.Errorf("failed to parse private key: %w", err)
	}

	address := crypto.PubkeyToAddress(privateKey.PublicKey)

	// Connect to blockchain
	client, err := ethclient.Dial(rpcURL)
	if err != nil {
		return nil, fmt.Errorf("failed to connect to RPC: %w", err)
	}

	// Get chain ID
	ctx := context.Background()
	chainID, err := client.ChainID(ctx)
	if err != nil {
		return nil, fmt.Errorf("failed to get chain ID: %w", err)
	}

	return &realFacilitatorEvmSigner{
		privateKey: privateKey,
		address:    address,
		client:     client,
		chainID:    chainID,
	}, nil
}

func (s *realFacilitatorEvmSigner) GetAddresses() []string {
	return []string{s.address.Hex()}
}

func (s *realFacilitatorEvmSigner) GetChainID(ctx context.Context) (*big.Int, error) {
	return s.chainID, nil
}

func (s *realFacilitatorEvmSigner) reserveNonce(ctx context.Context) (uint64, error) {
	s.nonceMu.Lock()
	defer s.nonceMu.Unlock()

	// Sync with chain so txs from outside this process (e.g. e2e harness
	// fundClientForRevoke) are reflected before we reserve the next nonce.
	pending, err := s.client.PendingNonceAt(ctx, s.address)
	if err != nil {
		return 0, fmt.Errorf("failed to get nonce: %w", err)
	}
	if !s.nonceInit || pending > s.nextNonce {
		s.nextNonce = pending
		s.nonceInit = true
	}

	nonce := s.nextNonce
	s.nextNonce++
	return nonce, nil
}

func (s *realFacilitatorEvmSigner) VerifyTypedData(
	ctx context.Context,
	address string,
	domain evmmech.TypedDataDomain,
	types map[string][]evmmech.TypedDataField,
	primaryType string,
	message map[string]interface{},
	signature []byte,
) (bool, error) {
	// Convert to apitypes for EIP-712 verification
	chainId := getBigIntFromInterface(domain.ChainID)
	typedData := apitypes.TypedData{
		Types:       make(apitypes.Types),
		PrimaryType: primaryType,
		Domain: apitypes.TypedDataDomain{
			Name:              getStringFromInterface(domain.Name),
			Version:           getStringFromInterface(domain.Version),
			ChainId:           (*math.HexOrDecimal256)(chainId),
			VerifyingContract: getStringFromInterface(domain.VerifyingContract),
		},
		Message: message,
	}

	// Convert types
	for typeName, fields := range types {
		typedFields := make([]apitypes.Type, len(fields))
		for i, field := range fields {
			typedFields[i] = apitypes.Type{
				Name: field.Name,
				Type: field.Type,
			}
		}
		typedData.Types[typeName] = typedFields
	}

	// Add EIP712Domain type if not present.
	//
	// Domain fields are conditionally declared based on which TypedDataDomain
	// fields are populated. go-ethereum's `apitypes.TypedDataDomain.Map()`
	// drops empty Name/Version/VerifyingContract and nil ChainID; if the type
	// list still names them, `HashStruct("EIP712Domain", ...)` errors with
	// "provided data '<nil>' doesn't match type 'string'" (Permit2's no-version
	// domain is the canonical case). Mirrors viem's `getTypesForEIP712Domain`
	// and the same fix applied to `go/mechanisms/evm/eip712.go`.
	if _, exists := typedData.Types["EIP712Domain"]; !exists {
		domainFields := make([]apitypes.Type, 0, 4)
		if typedData.Domain.Name != "" {
			domainFields = append(domainFields, apitypes.Type{Name: "name", Type: "string"})
		}
		if typedData.Domain.Version != "" {
			domainFields = append(domainFields, apitypes.Type{Name: "version", Type: "string"})
		}
		if typedData.Domain.ChainId != nil {
			domainFields = append(domainFields, apitypes.Type{Name: "chainId", Type: "uint256"})
		}
		if typedData.Domain.VerifyingContract != "" {
			domainFields = append(domainFields, apitypes.Type{Name: "verifyingContract", Type: "address"})
		}
		typedData.Types["EIP712Domain"] = domainFields
	}

	// Hash the data
	dataHash, err := typedData.HashStruct(typedData.PrimaryType, typedData.Message)
	if err != nil {
		return false, fmt.Errorf("failed to hash struct: %w", err)
	}

	domainSeparator, err := typedData.HashStruct("EIP712Domain", typedData.Domain.Map())
	if err != nil {
		return false, fmt.Errorf("failed to hash domain: %w", err)
	}

	rawData := []byte{0x19, 0x01}
	rawData = append(rawData, domainSeparator...)
	rawData = append(rawData, dataHash...)
	digest := crypto.Keccak256(rawData)

	// Recover the address from signature
	if len(signature) != 65 {
		return false, fmt.Errorf("invalid signature length: %d", len(signature))
	}

	// Adjust v value
	v := signature[64]
	if v >= 27 {
		v -= 27
	}

	sigCopy := make([]byte, 65)
	copy(sigCopy, signature)
	sigCopy[64] = v

	pubKey, err := crypto.SigToPub(digest, sigCopy)
	if err != nil {
		return false, fmt.Errorf("failed to recover public key: %w", err)
	}

	recoveredAddr := crypto.PubkeyToAddress(*pubKey)
	expectedAddr := common.HexToAddress(address)

	return bytes.Equal(recoveredAddr.Bytes(), expectedAddr.Bytes()), nil
}

func (s *realFacilitatorEvmSigner) ReadContract(
	ctx context.Context,
	contractAddress string,
	abiJSON []byte,
	method string,
	args ...interface{},
) (interface{}, error) {
	return s.ReadContractFrom(ctx, s.address.Hex(), contractAddress, abiJSON, method, args...)
}

// ReadContractFrom reads as an explicit sender, which the auth-capture escrow requires
// because it gates authorize, capture and void on msg.sender.
func (s *realFacilitatorEvmSigner) ReadContractFrom(
	ctx context.Context,
	from string,
	contractAddress string,
	abiJSON []byte,
	method string,
	args ...interface{},
) (interface{}, error) {
	// Parse ABI
	contractABI, err := abi.JSON(strings.NewReader(string(abiJSON)))
	if err != nil {
		return nil, fmt.Errorf("failed to parse ABI: %w", err)
	}

	methodObj, exists := contractABI.Methods[method]
	if !exists {
		return nil, fmt.Errorf("method %s not found in ABI", method)
	}

	// Pack the method call
	data, err := contractABI.Pack(method, args...)
	if err != nil {
		return nil, fmt.Errorf("failed to pack method call: %w", err)
	}

	// Set From to the facilitator address — required by the upto proxy which enforces
	// msg.sender == witness.facilitator in settle().
	to := common.HexToAddress(contractAddress)
	msg := ethereum.CallMsg{
		From: common.HexToAddress(from),
		To:   &to,
		Data: data,
	}

	result, err := s.client.CallContract(ctx, msg, nil)
	if err != nil {
		return nil, fmt.Errorf("failed to call contract: %w", err)
	}

	if len(methodObj.Outputs) == 0 {
		return nil, nil
	}

	// Unpack the result based on method
	output, err := methodObj.Outputs.Unpack(result)
	if err != nil {
		return nil, fmt.Errorf("failed to unpack result: %w", err)
	}

	// Return the first output (most contract reads return a single value)
	if len(output) > 0 {
		return output[0], nil
	}

	return nil, nil
}

func (s *realFacilitatorEvmSigner) WriteContract(
	ctx context.Context,
	contractAddress string,
	abiJSON []byte,
	method string,
	dataSuffix []byte,
	args ...interface{},
) (string, error) {
	return s.writeContract(ctx, contractAddress, abiJSON, method, dataSuffix, 0, args...)
}

func (s *realFacilitatorEvmSigner) SendTransaction(
	ctx context.Context,
	to string,
	data []byte,
) (string, error) {
	// Get nonce
	nonce, err := s.reserveNonce(ctx)
	if err != nil {
		return "", err
	}

	// Get gas price
	gasPrice, err := s.client.SuggestGasPrice(ctx)
	if err != nil {
		return "", fmt.Errorf("failed to get gas price: %w", err)
	}

	// Create transaction with raw data
	toAddr := common.HexToAddress(to)
	tx := types.NewTransaction(
		nonce,
		toAddr,
		big.NewInt(0), // value
		300000,        // gas limit
		gasPrice,
		data,
	)

	// Sign transaction
	signedTx, err := types.SignTx(tx, types.LatestSignerForChainID(s.chainID), s.privateKey)
	if err != nil {
		return "", fmt.Errorf("failed to sign transaction: %w", err)
	}

	// Send transaction
	err = s.client.SendTransaction(ctx, signedTx)
	if err != nil {
		return "", fmt.Errorf("failed to send transaction: %w", err)
	}

	return signedTx.Hash().Hex(), nil
}

func (s *realFacilitatorEvmSigner) WaitForTransactionReceipt(ctx context.Context, txHash string) (*evmmech.TransactionReceipt, error) {
	hash := common.HexToHash(txHash)

	// Poll for receipt
	for i := 0; i < 30; i++ { // 30 seconds timeout
		receipt, err := s.client.TransactionReceipt(ctx, hash)
		if err == nil && receipt != nil {
			return &evmmech.TransactionReceipt{
				Status:      uint64(receipt.Status),
				BlockNumber: receipt.BlockNumber.Uint64(),
				TxHash:      receipt.TxHash.Hex(),
				Logs:        receipt.Logs,
			}, nil
		}
		time.Sleep(1 * time.Second)
	}

	return nil, fmt.Errorf("transaction receipt not found after 30 seconds")
}

func (s *realFacilitatorEvmSigner) GetBalance(ctx context.Context, address string, tokenAddress string) (*big.Int, error) {
	if tokenAddress == "" || tokenAddress == "0x0000000000000000000000000000000000000000" {
		// Native balance
		balance, err := s.client.BalanceAt(ctx, common.HexToAddress(address), nil)
		if err != nil {
			return nil, fmt.Errorf("failed to get balance: %w", err)
		}
		return balance, nil
	}

	// ERC20 balance - need to call balanceOf
	// Minimal ERC20 ABI for balanceOf
	const erc20ABI = `[{"constant":true,"inputs":[{"name":"account","type":"address"}],"name":"balanceOf","outputs":[{"name":"","type":"uint256"}],"type":"function"}]`

	// Convert address to common.Address for ABI packing
	result, err := s.ReadContract(ctx, tokenAddress, []byte(erc20ABI), "balanceOf", common.HexToAddress(address))
	if err != nil {
		return nil, err
	}

	if balance, ok := result.(*big.Int); ok {
		return balance, nil
	}

	return nil, fmt.Errorf("unexpected balance type: %T", result)
}

func (s *realFacilitatorEvmSigner) GetCode(ctx context.Context, address string) ([]byte, error) {
	addr := common.HexToAddress(address)
	code, err := s.client.CodeAt(ctx, addr, nil)
	if err != nil {
		return nil, fmt.Errorf("failed to get code: %w", err)
	}
	return code, nil
}

// The three reads below make this signer an evmmech.FacilitatorEvmSignerWithGasReads. They
// matter only for broadcast failures the node does not label, such as transport or nonce errors:
// this signer sends with a fixed gas limit and no estimate, so a short relayer already gets the
// node's explicit "insufficient funds for gas", which settlement maps without these reads.
var _ evmmech.FacilitatorEvmSignerWithGasReads = (*realFacilitatorEvmSigner)(nil)

// EstimateCallGas sets no gas price and no fee cap: with one, the node limits the gas it tries
// to what the sender's balance pays for, which hides the shortfall.
func (s *realFacilitatorEvmSigner) EstimateCallGas(ctx context.Context, from string, to string, data []byte) (uint64, error) {
	toAddress := common.HexToAddress(to)
	return s.client.EstimateGas(ctx, ethereum.CallMsg{
		From: common.HexToAddress(from),
		To:   &toAddress,
		Data: data,
	})
}

func (s *realFacilitatorEvmSigner) GetNativeBalance(ctx context.Context, address string) (*big.Int, error) {
	return s.GetBalance(ctx, address, "")
}

// EstimateFeesPerGas returns the gas price for both values: this signer sends legacy
// transactions priced with SuggestGasPrice.
func (s *realFacilitatorEvmSigner) EstimateFeesPerGas(ctx context.Context) (*big.Int, *big.Int, error) {
	gasPrice, err := s.client.SuggestGasPrice(ctx)
	if err != nil {
		return nil, nil, fmt.Errorf("failed to get gas price: %w", err)
	}
	return gasPrice, new(big.Int).Set(gasPrice), nil
}

func (s *realFacilitatorEvmSigner) decodeRawTransaction(serialized string) (*types.Transaction, error) {
	txBytes, err := hexutil.Decode(serialized)
	if err != nil {
		return nil, fmt.Errorf("failed to decode signed transaction: %w", err)
	}
	tx := new(types.Transaction)
	if err := tx.UnmarshalBinary(txBytes); err != nil {
		return nil, fmt.Errorf("failed to unmarshal transaction: %w", err)
	}
	return tx, nil
}

func (s *realFacilitatorEvmSigner) sendRawTransaction(ctx context.Context, tx *types.Transaction) (string, error) {
	if err := s.client.SendTransaction(ctx, tx); err != nil {
		return "", fmt.Errorf("failed to send raw transaction: %w", err)
	}
	return tx.Hash().Hex(), nil
}

func (s *realFacilitatorEvmSigner) fundPayerGasIfNeeded(ctx context.Context, decodedTx *types.Transaction) error {
	chainSigner := types.LatestSignerForChainID(s.chainID)
	payerAddr, err := types.Sender(chainSigner, decodedTx)
	if err != nil {
		return fmt.Errorf("failed to recover sender: %w", err)
	}

	gasFeeCap := decodedTx.GasFeeCap()
	if gasFeeCap == nil {
		gasFeeCap = decodedTx.GasPrice()
	}
	gasCost := new(big.Int).Mul(new(big.Int).SetUint64(decodedTx.Gas()), gasFeeCap)

	payerBalance, err := s.client.BalanceAt(ctx, payerAddr, nil)
	if err != nil {
		return fmt.Errorf("failed to get payer balance: %w", err)
	}
	if payerBalance.Cmp(gasCost) >= 0 {
		return nil
	}

	deficit := new(big.Int).Sub(gasCost, payerBalance)
	log.Printf("⛽ Funding payer %s with %s wei for gas", payerAddr.Hex(), deficit.String())

	fundNonce, err := s.reserveNonce(ctx)
	if err != nil {
		return err
	}
	fundGasPrice, err := s.client.SuggestGasPrice(ctx)
	if err != nil {
		return fmt.Errorf("failed to get gas price: %w", err)
	}

	fundTx := types.NewTransaction(fundNonce, payerAddr, deficit, 21000, fundGasPrice, nil)
	signedFundTx, err := types.SignTx(fundTx, chainSigner, s.privateKey)
	if err != nil {
		return fmt.Errorf("failed to sign funding tx: %w", err)
	}
	if err := s.client.SendTransaction(ctx, signedFundTx); err != nil {
		return fmt.Errorf("failed to send funding tx: %w", err)
	}

	fundReceipt, err := s.WaitForTransactionReceipt(ctx, signedFundTx.Hash().Hex())
	if err != nil || fundReceipt.Status != evmmech.TxStatusSuccess {
		return fmt.Errorf("gas funding failed: %s", signedFundTx.Hash().Hex())
	}
	log.Printf("⛽ Gas funding confirmed: %s", signedFundTx.Hash().Hex())
	return nil
}

func (s *realFacilitatorEvmSigner) SendTransactions(ctx context.Context, transactions []erc20approvalgassponsor.TransactionRequest) ([]string, error) {
	var hashes []string
	for _, tx := range transactions {
		var hash string
		var err error
		if tx.Serialized != "" {
			decodedTx, decErr := s.decodeRawTransaction(tx.Serialized)
			if decErr != nil {
				return hashes, fmt.Errorf("transaction_failed: %w", decErr)
			}
			if fundErr := s.fundPayerGasIfNeeded(ctx, decodedTx); fundErr != nil {
				return hashes, fmt.Errorf("transaction_failed: %w", fundErr)
			}
			hash, err = s.sendRawTransaction(ctx, decodedTx)
		} else if tx.Call != nil {
			hash, err = s.WriteContract(ctx, tx.Call.Address, tx.Call.ABI, tx.Call.Function, tx.Call.DataSuffix, tx.Call.Args...)
		} else {
			return hashes, fmt.Errorf("transaction_failed: empty transaction request")
		}
		if err != nil {
			return hashes, fmt.Errorf("transaction_failed: %w", err)
		}
		receipt, err := s.WaitForTransactionReceipt(ctx, hash)
		if err != nil || receipt.Status != evmmech.TxStatusSuccess {
			return hashes, fmt.Errorf("transaction_failed: %s", hash)
		}
		hashes = append(hashes, hash)
	}
	return hashes, nil
}

// Helper functions for type conversion
func getStringFromInterface(v interface{}) string {
	if v == nil {
		return ""
	}
	switch val := v.(type) {
	case string:
		return val
	case *string:
		if val != nil {
			return *val
		}
	}
	return ""
}

func getBigIntFromInterface(v interface{}) *big.Int {
	if v == nil {
		return big.NewInt(0)
	}
	switch val := v.(type) {
	case *big.Int:
		return val
	case int64:
		return big.NewInt(val)
	case string:
		n, _ := new(big.Int).SetString(val, 10)
		return n
	}
	return big.NewInt(0)
}

var (
	bazaarCatalog     = NewBazaarCatalog()
	verifiedPayments  = make(map[string]int64)
	verificationMutex = &sync.RWMutex{}
)

func createPaymentHash(paymentPayload x402.PaymentPayload) string {
	data, _ := json.Marshal(paymentPayload)
	hash := sha256.Sum256(data)
	return hex.EncodeToString(hash[:])
}

func hashBytes(data []byte) string {
	hash := sha256.Sum256(data)
	return hex.EncodeToString(hash[:])
}

// isBatchSettlementRequirements reports whether the payment requirements use
// the batch-settlement scheme. Used by the verify-hash cache hooks to exempt
// batch-settlement flows: the resource server rewrites refund and voucher
// payloads between /verify and /settle, so the verify-time payload hash never
// matches the settle-time hash for those flows. Mirrors the TS e2e facilitator.
func isBatchSettlementRequirements(req x402.PaymentRequirementsView) bool {
	if req == nil {
		return false
	}
	return req.GetScheme() == batchsettlement.SchemeBatched
}

// skipsVerifyBeforeSettle reports whether the verified-payment cache check has
// to be bypassed for these requirements. Escrow and upfront flows settle without
// a prior /verify, and batch-settlement rewrites the payload between verify and
// settle, so in both cases the cache lookup would never hit. Mirrors the TS e2e
// facilitator (e2e/facilitators/typescript/index.ts).
func skipsVerifyBeforeSettle(req x402.PaymentRequirementsView) bool {
	if isBatchSettlementRequirements(req) {
		return true
	}
	if req == nil {
		return false
	}
	flow, _ := req.GetExtra()["paymentFlow"].(string)
	return flow == string(x402.PaymentFlowEscrow) || flow == string(x402.PaymentFlowUpfront)
}

// Real SVM facilitator signer
type realFacilitatorSvmSigner struct {
	privateKey solana.PrivateKey
	rpcClients map[string]*rpc.Client
	rpcURL     string
}

func newRealFacilitatorSvmSigner(privateKeyBase58 string, rpcURL string) (*realFacilitatorSvmSigner, error) {
	privateKey, err := solana.PrivateKeyFromBase58(privateKeyBase58)
	if err != nil {
		return nil, fmt.Errorf("failed to parse Solana private key: %w", err)
	}

	return &realFacilitatorSvmSigner{
		privateKey: privateKey,
		rpcClients: make(map[string]*rpc.Client),
		rpcURL:     rpcURL,
	}, nil
}

// getRPC is a private helper method to get RPC client for a network
func (s *realFacilitatorSvmSigner) getRPC(ctx context.Context, network string) (*rpc.Client, error) {
	if client, ok := s.rpcClients[network]; ok {
		return client, nil
	}

	rpcURL := s.rpcURL
	if rpcURL == "" {
		config, err := svmmech.GetNetworkConfig(network)
		if err != nil {
			return nil, err
		}
		rpcURL = config.RPCURL
	}

	client := rpc.New(rpcURL)
	s.rpcClients[network] = client
	return client, nil
}

func (s *realFacilitatorSvmSigner) SignTransaction(ctx context.Context, tx *solana.Transaction, feePayer solana.PublicKey, network string) error {
	// Verify feePayer matches our key
	if feePayer != s.privateKey.PublicKey() {
		return fmt.Errorf("no signer for feePayer %s. Available: %s", feePayer, s.privateKey.PublicKey())
	}

	messageBytes, err := tx.Message.MarshalBinary()
	if err != nil {
		return fmt.Errorf("failed to marshal message: %w", err)
	}

	signature, err := s.privateKey.Sign(messageBytes)
	if err != nil {
		return fmt.Errorf("failed to sign: %w", err)
	}

	accountIndex, err := tx.GetAccountIndex(s.privateKey.PublicKey())
	if err != nil {
		return fmt.Errorf("failed to get account index: %w", err)
	}

	if len(tx.Signatures) <= int(accountIndex) {
		newSignatures := make([]solana.Signature, accountIndex+1)
		copy(newSignatures, tx.Signatures)
		tx.Signatures = newSignatures
	}

	tx.Signatures[accountIndex] = signature
	return nil
}

func (s *realFacilitatorSvmSigner) SimulateTransaction(ctx context.Context, tx *solana.Transaction, network string, opts *svmmech.FacilitatorSimulateTransactionOptions) error {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return err
	}

	simResult, err := rpcClient.SimulateTransactionWithOpts(ctx, tx, svmmech.SimulationRPCOpts(opts))
	if err != nil {
		return fmt.Errorf("simulation failed: %w", err)
	}

	if simResult != nil && simResult.Value != nil && simResult.Value.Err != nil {
		return fmt.Errorf("simulation failed: transaction would fail on-chain")
	}

	return nil
}

func (s *realFacilitatorSvmSigner) SendTransaction(ctx context.Context, tx *solana.Transaction, network string) (solana.Signature, error) {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return solana.Signature{}, err
	}

	sig, err := rpcClient.SendTransactionWithOpts(ctx, tx, rpc.TransactionOpts{
		SkipPreflight:       true,
		PreflightCommitment: svmmech.DefaultCommitment,
	})
	if err != nil {
		return solana.Signature{}, fmt.Errorf("failed to send transaction: %w", err)
	}

	return sig, nil
}

func (s *realFacilitatorSvmSigner) ConfirmTransaction(ctx context.Context, signature solana.Signature, network string) error {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return err
	}

	for attempt := 0; attempt < svmmech.MaxConfirmAttempts; attempt++ {
		// Check for context cancellation
		select {
		case <-ctx.Done():
			return ctx.Err()
		default:
		}

		// Try getSignatureStatuses first (faster)
		statuses, err := rpcClient.GetSignatureStatuses(ctx, true, signature)
		if err == nil && statuses != nil && statuses.Value != nil && len(statuses.Value) > 0 {
			status := statuses.Value[0]
			if status != nil {
				// status.Err is already set at processed, where the block can still be dropped,
				// so a failure is only final once the transaction is confirmed.
				if status.ConfirmationStatus == rpc.ConfirmationStatusConfirmed ||
					status.ConfirmationStatus == rpc.ConfirmationStatusFinalized {
					if status.Err != nil {
						return &svmmech.TransactionOnchainFailureError{Message: fmt.Sprintf("transaction %s failed on-chain: %v", signature, status.Err)}
					}
					return nil
				}
			}
		}

		// Fallback to getTransaction
		if err != nil {
			txResult, txErr := rpcClient.GetTransaction(ctx, signature, &rpc.GetTransactionOpts{
				Encoding:   solana.EncodingBase58,
				Commitment: svmmech.DefaultCommitment,
			})

			if txErr == nil && txResult != nil && txResult.Meta != nil {
				if txResult.Meta.Err != nil {
					return &svmmech.TransactionOnchainFailureError{Message: fmt.Sprintf("transaction %s failed on-chain: %v", signature, txResult.Meta.Err)}
				}
				return nil
			}
		}

		// Wait before retrying
		delay := svmmech.ConfirmRetryDelay
		if attempt < svmmech.ConfirmInitialAttempts {
			delay = svmmech.ConfirmInitialRetryDelay
		}
		time.Sleep(delay)
	}

	return fmt.Errorf("transaction confirmation timed out after %d attempts", svmmech.MaxConfirmAttempts)
}

func (s *realFacilitatorSvmSigner) GetAccountInfo(
	ctx context.Context,
	account solana.PublicKey,
	network string,
	opts *rpc.GetAccountInfoOpts,
) (*rpc.GetAccountInfoResult, error) {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return nil, err
	}
	return rpcClient.GetAccountInfoWithOpts(ctx, account, opts)
}

func (s *realFacilitatorSvmSigner) GetLatestBlockhash(ctx context.Context, network string) (solana.Hash, uint64, error) {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return solana.Hash{}, 0, err
	}
	latest, err := rpcClient.GetLatestBlockhash(ctx, rpc.CommitmentFinalized)
	if err != nil {
		return solana.Hash{}, 0, err
	}
	return latest.Value.Blockhash, latest.Value.LastValidBlockHeight, nil
}

func (s *realFacilitatorSvmSigner) GetSlot(ctx context.Context, network string, commitment rpc.CommitmentType) (uint64, error) {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return 0, err
	}
	return rpcClient.GetSlot(ctx, commitment)
}

func (s *realFacilitatorSvmSigner) GetProgramAccounts(
	ctx context.Context,
	network string,
	programID solana.PublicKey,
	opts *rpc.GetProgramAccountsOpts,
) (rpc.GetProgramAccountsResult, error) {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return nil, err
	}
	return rpcClient.GetProgramAccountsWithOpts(ctx, programID, opts)
}

func (s *realFacilitatorSvmSigner) SimulateTransactionWithInnerInstructions(ctx context.Context, tx *solana.Transaction, network string) ([]rpc.InnerInstruction, error) {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return nil, err
	}
	return svmmech.SimulateWithInnerInstructions(ctx, rpcClient, tx)
}

func (s *realFacilitatorSvmSigner) GetConfirmedTransactionInnerInstructions(ctx context.Context, signature solana.Signature, network string) ([]rpc.InnerInstruction, solana.PublicKeySlice, error) {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return nil, nil, err
	}
	return svmmech.ConfirmedTransactionInnerInstructions(ctx, rpcClient, signature)
}

func (s *realFacilitatorSvmSigner) GetConfirmedTransaction(ctx context.Context, signature solana.Signature, network string) (*svmmech.FacilitatorConfirmedTransaction, error) {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return nil, err
	}
	return svmmech.ConfirmedTransactionEvidence(ctx, rpcClient, signature)
}

func (s *realFacilitatorSvmSigner) GetTokenAccountBalance(ctx context.Context, tokenAccount solana.PublicKey, network string) (uint64, bool, error) {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return 0, false, err
	}
	return svmmech.TokenAccountBalance(ctx, rpcClient, tokenAccount)
}

func (s *realFacilitatorSvmSigner) FetchAddressLookupTables(ctx context.Context, tables []solana.PublicKey, network string) (map[solana.PublicKey]solana.PublicKeySlice, error) {
	rpcClient, err := s.getRPC(ctx, network)
	if err != nil {
		return nil, err
	}
	return svmmech.AddressLookupTables(ctx, rpcClient, tables)
}

func (s *realFacilitatorSvmSigner) GetAddresses(ctx context.Context, network string) []solana.PublicKey {
	return []solana.PublicKey{s.privateKey.PublicKey()}
}

// catalogTestnetCaip2 reads testnet.caip2 from e2e/config/mechanisms_<id>.json.
func catalogTestnetCaip2(networkID string) (string, error) {
	candidates := []string{}
	if injected := os.Getenv("E2E_MECHANISMS_CATALOG"); injected != "" {
		candidates = append(candidates, injected)
	}
	dir, err := os.Getwd()
	if err != nil {
		return "", err
	}
	for {
		candidates = append(candidates, filepath.Join(dir, "config"))
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		dir = parent
	}
	for _, catalogDir := range candidates {
		path := filepath.Join(catalogDir, fmt.Sprintf("mechanisms_%s.json", networkID))
		raw, readErr := os.ReadFile(path)
		if readErr != nil {
			continue
		}
		var file struct {
			Testnet struct {
				Caip2 string `json:"caip2"`
			} `json:"testnet"`
		}
		if err := json.Unmarshal(raw, &file); err != nil {
			return "", fmt.Errorf("%s: %w", path, err)
		}
		if file.Testnet.Caip2 == "" {
			return "", fmt.Errorf("%s: missing testnet.caip2", path)
		}
		return file.Testnet.Caip2, nil
	}
	return "", fmt.Errorf("could not locate mechanisms_%s.json", networkID)
}

// resolveNetworkCaip2 prefers `${ID}_NETWORK`, else catalog testnet CAIP-2.
func resolveNetworkCaip2(networkID string) string {
	if fromEnv := os.Getenv(strings.ToUpper(networkID) + "_NETWORK"); fromEnv != "" {
		return fromEnv
	}
	caip2, err := catalogTestnetCaip2(networkID)
	if err != nil {
		log.Fatalf("❌ %v", err)
	}
	return caip2
}

// caip2Pattern derives a CAIP-2 namespace wildcard (eip155:*) from a concrete CAIP-2 id.
func caip2Pattern(caip2 string) string {
	ns, _, ok := strings.Cut(caip2, ":")
	if !ok || ns == "" {
		log.Fatalf("❌ invalid caip2: %s", caip2)
	}
	return ns + ":*"
}

// networkCaip2Pattern is the client/resource-server registration pattern for a catalog network.
func networkCaip2Pattern(networkID string) string {
	return caip2Pattern(resolveNetworkCaip2(networkID))
}

// Network configuration helpers
func getEvmRpcUrl(network string) string {
	// Check for custom RPC URL first
	if url := os.Getenv("EVM_RPC_URL"); url != "" {
		return url
	}
	// Default RPC URLs based on network
	switch network {
	case "eip155:8453":
		return "https://mainnet.base.org"
	case "eip155:84532":
		return "https://sepolia.base.org"
	default:
		return "https://sepolia.base.org"
	}
}

func getSvmRpcUrl(network string) string {
	// Check for custom RPC URL first
	if url := os.Getenv("SVM_RPC_URL"); url != "" {
		return url
	}
	// Default RPC URLs based on network
	switch network {
	case "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp":
		return "https://api.mainnet-beta.solana.com"
	case "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1":
		return "https://api.devnet.solana.com"
	default:
		return "https://api.devnet.solana.com"
	}
}

func getCasperRpcUrl(network string) string {
	// Check for custom RPC URL first
	if url := os.Getenv("CASPER_RPC_URL"); url != "" {
		return url
	}
	// Default RPC URLs based on network — matches e2e/config/mechanisms_casper.json.
	switch network {
	case "casper:casper":
		return "https://node.mainnet.casper.network/rpc"
	case "casper:casper-test":
		return "https://node.testnet.casper.network/rpc"
	default:
		return "https://node.testnet.casper.network/rpc"
	}
}

// Map v2 CAIP-2 network to v1 network name
func getV1EvmNetwork(network string) string {
	switch network {
	case "eip155:8453":
		return "base"
	case "eip155:84532":
		return "base-sepolia"
	default:
		return "base-sepolia"
	}
}

const defaultSvmComputeUnitPriceMicroLamports uint64 = 100_000

func svmComputeUnitPriceMicroLamports() uint64 {
	raw := strings.TrimSpace(os.Getenv("SVM_COMPUTE_UNIT_PRICE_MICROLAMPORTS"))
	if raw == "" {
		return defaultSvmComputeUnitPriceMicroLamports
	}
	price, err := strconv.ParseUint(raw, 10, 64)
	if err != nil {
		log.Fatalf("Invalid SVM_COMPUTE_UNIT_PRICE_MICROLAMPORTS %q: %v", raw, err)
	}
	return price
}

func buildSvmBatchFacilitatorConfig(svmNetwork, archiveRpcURL string) *batchsvmfac.Config {
	bindingStore := strings.TrimSpace(strings.ToLower(os.Getenv("FACILITATOR_SVM_BATCH_BINDING_STORE")))
	useInMemoryStore := bindingStore == "" ||
		bindingStore == "memory" ||
		bindingStore == "inmemory" ||
		bindingStore == "true" ||
		bindingStore == "1"

	computeUnitPrice := svmComputeUnitPriceMicroLamports()
	cfg := &batchsvmfac.Config{ComputeUnitPriceMicroLamports: &computeUnitPrice}
	if archiveRpcURL != "" {
		cfg.ReceiverBindingHistoryReader = batchsvmfac.NewReceiverBindingHistoryReader(map[string]string{
			svmNetwork: archiveRpcURL,
		})
		log.Printf("SVM batch-settlement binding history RPC: %s", archiveRpcURL)
	} else if !useInMemoryStore {
		log.Printf("SVM batch-settlement: FACILITATOR_SVM_BATCH_BINDING_STORE=none; receiver bindings fall back to RPC history when not on the channel row")
	}
	return cfg
}

func getV1SvmNetwork(network string) string {
	switch network {
	case "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp":
		return "solana"
	case "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1":
		return "solana-devnet"
	default:
		return "solana-devnet"
	}
}

func main() {
	// Get configuration from environment
	port := os.Getenv("PORT")
	if port == "" {
		port = DefaultPort
	}

	// Network configuration — harness-injected `${ID}_NETWORK` or catalog testnet
	evmNetwork := resolveNetworkCaip2("evm")
	svmNetwork := resolveNetworkCaip2("svm")
	casperNetwork := resolveNetworkCaip2("casper")
	cantonNetwork := resolveNetworkCaip2("canton")

	evmPrivateKey := os.Getenv("FACILITATOR_EVM_PRIVATE_KEY")
	svmPrivateKey := os.Getenv("FACILITATOR_SVM_PRIVATE_KEY")
	casperPrivateKey := os.Getenv("FACILITATOR_CASPER_PRIVATE_KEY")
	cantonParty := os.Getenv("FACILITATOR_CANTON_PARTY")
	if evmPrivateKey == "" && svmPrivateKey == "" && casperPrivateKey == "" && cantonParty == "" {
		log.Fatal("❌ At least one of FACILITATOR_EVM_PRIVATE_KEY, FACILITATOR_SVM_PRIVATE_KEY, FACILITATOR_CASPER_PRIVATE_KEY, or FACILITATOR_CANTON_PARTY is required")
	}

	facilitator := x402.Newx402Facilitator()
	var evmSigner *realFacilitatorEvmSigner
	var batchChannelManager *batchedevm.FacilitatorChannelManager

	voucherStoreEnabled := func() bool {
		raw := strings.TrimSpace(strings.ToLower(os.Getenv("E2E_FACILITATOR_VOUCHER_STORE")))
		return raw == "1" || raw == "true" || raw == "yes"
	}()

	if evmPrivateKey != "" {
		log.Printf("🌐 EVM Network: %s", evmNetwork)
		evmRpcUrl := getEvmRpcUrl(evmNetwork)
		log.Printf("🌐 EVM RPC URL: %s", evmRpcUrl)
		var err error
		evmSigner, err = newRealFacilitatorEvmSigner(evmPrivateKey, evmRpcUrl)
		if err != nil {
			log.Fatalf("Failed to create EVM signer: %v", err)
		}

		chainID, _ := evmSigner.GetChainID(context.Background())
		addresses := evmSigner.GetAddresses()
		log.Printf("EVM Facilitator account: %s", addresses[0])
		log.Printf("Connected to chain ID: %s", chainID.String())

		evmConfig := &exactevm.ExactEvmSchemeConfig{}
		facilitator.Register([]x402.Network{x402.Network(evmNetwork)}, exactevm.NewExactEvmScheme(evmSigner, evmConfig))
		facilitator.Register([]x402.Network{x402.Network(evmNetwork)}, uptoevm.NewUptoEvmScheme(evmSigner, nil))

		batchedAuthorizer, err := newBatchedAuthorizerSigner(evmPrivateKey)
		if err != nil {
			log.Fatalf("Failed to create batch-settlement authorizer: %v", err)
		}
		log.Printf("EVM Receiver Authorizer (batch-settlement): %s", batchedAuthorizer.Address())

		batchRefundIdentity := batchedevm.BatchSettlementEvmSchemeConfig{
			ResolveCallerIdentity: func(_ batchedevm.DelegatedSettleContext) (string, error) {
				return "x402-e2e", nil
			},
			DelegatedAuthStore: channelstorage.NewInMemoryDelegatedAuthStore(),
		}
		if voucherStoreEnabled {
			store := channelstorage.NewInMemoryChannelStorage[*batchedevm.FacilitatorChannel]()
			batchConfig := batchRefundIdentity
			batchConfig.VoucherStore = &batchedevm.VoucherStoreConfig{
				Storage:             store,
				WithdrawDelay:       900,
				SettleTargetStorage: channelstorage.NewInMemorySettleTargetStorage(),
			}
			batchScheme, err := batchedevm.NewBatchSettlementEvmSchemeWithConfig(evmSigner, batchedAuthorizer, &batchConfig)
			if err != nil {
				log.Fatalf("Failed to create batch-settlement scheme with voucher store: %v", err)
			}
			facilitator.Register(
				[]x402.Network{x402.Network(evmNetwork)},
				batchScheme,
			)
			batchChannelManager, err = batchScheme.CreateChannelManager(nil)
			if err != nil {
				log.Fatalf("Failed to create voucher-store channel manager: %v", err)
			}
			claimSecs, settleSecs, refundSecs, refundIdle := 60, 120, 180, 180
			batchChannelManager.Start(batchedevm.FacilitatorAutoConfig{
				ClaimIntervalSecs:  &claimSecs,
				SettleIntervalSecs: &settleSecs,
				RefundIntervalSecs: &refundSecs,
				RefundIdleSecs:     &refundIdle,
				MaxClaimsPerBatch:  100,
				OnClaim: func(r batchedevm.FacilitatorClaimResult) {
					log.Printf("[voucher store] Claimed %d vouchers (tx: %s)", r.Vouchers, r.Transaction)
				},
				OnSettle: func(r batchedevm.FacilitatorSettleResult) {
					log.Printf("[voucher store] Settled %s (tx: %s)", r.Receiver, r.Transaction)
				},
				OnRefund: func(r batchedevm.FacilitatorRefundResult) {
					log.Printf("[voucher store] Refunded channel %s (tx: %s)", r.Channel, r.Transaction)
				},
				OnError: func(e error) {
					log.Printf("[voucher store] Settlement error: %v", e)
				},
			})
			log.Printf("Facilitator voucher store: enabled (in-memory, withdrawDelay 900s)")
		} else {
			batchScheme, err := batchedevm.NewBatchSettlementEvmSchemeWithConfig(evmSigner, batchedAuthorizer, &batchRefundIdentity)
			if err != nil {
				log.Fatalf("Failed to create batch-settlement scheme: %v", err)
			}
			facilitator.Register(
				[]x402.Network{x402.Network(evmNetwork)},
				batchScheme,
			)
		}

		authCaptureDelegatedStorage := authcapturefacilitator.NewInMemoryAuthCaptureDelegatedAuthStorage()
		authCaptureAuthorizer, err := newBatchedAuthorizerSigner(evmPrivateKey)
		if err != nil {
			log.Fatalf("Failed to create auth-capture delegated authorizer: %v", err)
		}
		log.Printf("EVM Receiver Authorizer (auth-capture): %s", authCaptureAuthorizer.Address())
		customOperators := authCaptureCustomOperators()
		if len(customOperators) > 0 {
			log.Printf("EVM Auth-capture custom operators: %v", customOperators)
		}
		facilitator.Register(
			[]x402.Network{x402.Network(evmNetwork)},
			authcapturefacilitator.NewAuthCaptureEvmScheme(evmSigner, authcapturefacilitator.AuthCaptureEvmSchemeConfig{
				CaptureAuthorizer:    addresses[0],
				AuthorizerSigner:     authCaptureAuthorizer,
				DelegatedAuthStorage: authCaptureDelegatedStorage,
				ResolveCallerIdentity: func(ctx context.Context, _ authcapturefacilitator.DelegatedSettleContext) (string, error) {
					return "x402-e2e", nil
				},
				OnStorageError: func(err error, network x402.Network, paymentInfoHash string) {
					log.Printf("[delegated-auth-storage] network=%s paymentInfoHash=%s err=%v", network, paymentInfoHash, err)
				},
				Operators: customOperators,
			}),
		)

		evmV1Config := &exactevmv1.ExactEvmSchemeV1Config{}
		facilitator.RegisterV1(
			[]x402.Network{x402.Network(getV1EvmNetwork(evmNetwork))},
			exactevmv1.NewExactEvmSchemeV1(evmSigner, evmV1Config),
		)

		facilitator.RegisterExtension(eip2612gassponsor.EIP2612GasSponsoring)
		facilitator.RegisterExtension(&erc20approvalgassponsor.Erc20ApprovalFacilitatorExtension{Signer: evmSigner})
	}

	if svmPrivateKey != "" {
		log.Printf("🌐 SVM Network: %s", svmNetwork)
		svmRpcUrl := getSvmRpcUrl(svmNetwork)
		log.Printf("🌐 SVM RPC URL: %s", svmRpcUrl)
		svmSigner, err := newRealFacilitatorSvmSigner(svmPrivateKey, svmRpcUrl)
		if err != nil {
			log.Fatalf("Failed to create SVM signer: %v", err)
		}

		svmAddresses := svmSigner.GetAddresses(context.Background(), svmNetwork)
		log.Printf("SVM Facilitator account: %s", svmAddresses[0].String())

		facilitator.Register(
			[]x402.Network{x402.Network(svmNetwork)},
			svm.NewExactSvmScheme(svmSigner, &svm.Config{EnableSmartWalletVerification: true, MaxSplits: 8, AtaCreationSponsored: true}),
		)
		uptoComputeUnitPrice := svmComputeUnitPriceMicroLamports()
		facilitator.Register(
			[]x402.Network{x402.Network(svmNetwork)},
			uptosvm.NewUptoSvmScheme(svmSigner, &uptosvm.Config{ComputeUnitPriceMicroLamports: &uptoComputeUnitPrice}),
		)
		archiveRpcURL := strings.TrimSpace(os.Getenv("SVM_ARCHIVE_RPC_URL"))
		facilitator.Register(
			[]x402.Network{x402.Network(svmNetwork)},
			batchsvmfac.NewBatchSvmScheme(
				context.Background(),
				svmSigner,
				buildSvmBatchFacilitatorConfig(svmNetwork, archiveRpcURL),
			),
		)
		facilitator.RegisterV1(
			[]x402.Network{x402.Network(getV1SvmNetwork(svmNetwork))},
			svmv1.NewExactSvmSchemeV1(svmSigner),
		)
	}

	if casperPrivateKey != "" {
		log.Printf("🌐 Casper Network: %s", casperNetwork)
		casperRpcUrl := getCasperRpcUrl(casperNetwork)
		log.Printf("🌐 Casper RPC URL: %s", casperRpcUrl)

		casperAlgo := os.Getenv("FACILITATOR_CASPER_PRIVATE_KEY_ALGORITHM")
		casperKey, err := caspersigners.NewPrivateKeyFromSecret(casperPrivateKey, casperAlgo)
		if err != nil {
			log.Fatalf("Failed to parse Casper private key: %v", err)
		}

		casperSpeculativeRpcURL := os.Getenv("CASPER_SPECULATIVE_RPC_URL")
		var speculativeRpcURLs map[string]string
		if casperSpeculativeRpcURL != "" {
			log.Printf("🌐 Casper Speculative Exec RPC URL: %s", casperSpeculativeRpcURL)
			speculativeRpcURLs = map[string]string{casperNetwork: casperSpeculativeRpcURL}
		}

		var casperSigner *caspersigners.FacilitatorSigner
		casperSigner = caspersigners.NewFacilitatorSigner(
			caspersigners.FacilitatorSignerConfig{
				Keys:               map[string]keypair.PrivateKey{casperNetwork: *casperKey},
				RpcURLs:            map[string]string{casperNetwork: casperRpcUrl},
				SpeculativeRpcURLs: speculativeRpcURLs,
			},
		)

		casperAddresses := casperSigner.GetAddresses(context.Background(), casperNetwork)
		log.Printf("Casper Facilitator account: %s", casperAddresses[0])

		facilitator.Register(
			[]x402.Network{x402.Network(casperNetwork)},
			exactcasper.NewExactCasperScheme(casperSigner, nil),
		)
	}

	if cantonParty != "" {
		log.Printf("🌐 Canton Network: %s", cantonNetwork)
		cantonSigner := cantonsigners.NewFacilitatorSigner(cantonsigners.FacilitatorSignerConfig{
			Ledger: cantonledger.Config{
				ParticipantURL: os.Getenv("CANTON_PARTICIPANT_URL"),
				Token:          os.Getenv("CANTON_TOKEN"),
				UserID:         os.Getenv("CANTON_USER_ID"),
				SynchronizerID: os.Getenv("CANTON_SYNCHRONIZER_ID"),
			},
			FacilitatorParties: []string{cantonParty},
		})

		cantonAddresses := cantonSigner.GetAddresses()
		log.Printf("Canton Facilitator account: %s", cantonAddresses[0])

		facilitator.Register(
			[]x402.Network{x402.Network(cantonNetwork)},
			exactcanton.NewExactCantonScheme(cantonSigner, exactcanton.Config{
				SynchronizerID: os.Getenv("CANTON_SYNCHRONIZER_ID"),
				Networks:       []x402.Network{x402.Network(cantonNetwork)},
			}),
		)
	}

	// Register the Bazaar discovery extension
	facilitator.RegisterExtension(exttypes.BAZAAR)

	// Lifecycle hooks for payment tracking and discovery
	facilitator.
		OnAfterVerify(func(ctx x402.FacilitatorVerifyResultContext) error {
			// Hook 1: Track verified payment for verify→settle flow validation
			if ctx.Result.IsValid {
				paymentHash := hashBytes(ctx.PayloadBytes)
				verificationMutex.Lock()
				verifiedPayments[paymentHash] = time.Now().Unix()
				verificationMutex.Unlock()

				log.Printf("✅ Payment verified: %s", paymentHash)

				// Hook 2: Extract and catalog Bazaar discovery info using bazaar package
				discovered, err := bazaar.ExtractDiscoveredResourceFromPaymentPayload(
					ctx.PayloadBytes,
					ctx.RequirementsBytes,
					true, // validate
				)
				if err != nil {
					log.Printf("Warning: Failed to extract discovery info: %v", err)
				} else if discovered != nil {
					log.Printf("📝 Cataloging discovered resource: %s %s", discovered.Method, discovered.ResourceURL)
					if discovered.ServiceName != "" {
						log.Printf("   Service: %s", discovered.ServiceName)
					}
					if len(discovered.Tags) > 0 {
						log.Printf("   Tags: %s", strings.Join(discovered.Tags, ", "))
					}

					// Unmarshal requirements for cataloging based on version
					version := ctx.Payload.GetVersion()
					if version == 2 {
						var requirements x402.PaymentRequirements
						if err := json.Unmarshal(ctx.RequirementsBytes, &requirements); err == nil {
							reqJSON, marshalErr := json.Marshal(requirements)
							if marshalErr == nil {
								bazaarCatalog.Add(bazaar.DiscoveryResource{
									Resource:    discovered.ResourceURL,
									Type:        discovered.InputType(),
									X402Version: version,
									Accepts:     []json.RawMessage{reqJSON},
									LastUpdated: time.Now().UTC().Format(time.RFC3339),
									Description: discovered.Description,
									MimeType:    discovered.MimeType,
									ServiceName: discovered.ServiceName,
									Tags:        discovered.Tags,
									IconUrl:     discovered.IconUrl,
									Extensions:  discovered.Extensions,
								})
							}
						}
					} else if version == 1 {
						var requirementsV1 x402types.PaymentRequirementsV1
						if err := json.Unmarshal(ctx.RequirementsBytes, &requirementsV1); err == nil {
							// Convert V1 requirements to V2 format for catalog
							// This is acceptable for e2e testing as catalog interface expects V2
							requirements := x402.PaymentRequirements{
								Scheme:            requirementsV1.Scheme,
								Network:           requirementsV1.Network,
								Asset:             requirementsV1.Asset,
								Amount:            requirementsV1.MaxAmountRequired, // V1 uses maxAmountRequired
								PayTo:             requirementsV1.PayTo,
								MaxTimeoutSeconds: requirementsV1.MaxTimeoutSeconds,
							}
							reqJSON, marshalErr := json.Marshal(requirements)
							if marshalErr == nil {
								bazaarCatalog.Add(bazaar.DiscoveryResource{
									Resource:    discovered.ResourceURL,
									Type:        discovered.InputType(),
									X402Version: version,
									Accepts:     []json.RawMessage{reqJSON},
									LastUpdated: time.Now().UTC().Format(time.RFC3339),
									Description: discovered.Description,
									MimeType:    discovered.MimeType,
									ServiceName: discovered.ServiceName,
									Tags:        discovered.Tags,
									IconUrl:     discovered.IconUrl,
									Extensions:  discovered.Extensions,
								})
							}
						}
					}
				}
			}
			return nil
		}).
		OnBeforeSettle(func(ctx x402.FacilitatorSettleContext) (*x402.FacilitatorBeforeHookResult, error) {
			// Hook 3: Validate payment was previously verified.
			//
			// Batch-settlement is exempt: the resource server's `BeforeSettleHook`
			// rewrites refund payloads (adds claims/amount/refundNonce) and rewrites
			// voucher commits before /settle, so the payload bytes seen at settle
			// time differ from the verify-time bytes. Escrow and upfront flows are
			// exempt because they settle without a prior /verify.
			if skipsVerifyBeforeSettle(ctx.Requirements) {
				return nil, nil
			}

			paymentHash := hashBytes(ctx.PayloadBytes)
			verificationMutex.RLock()
			verificationTimestamp, verified := verifiedPayments[paymentHash]
			verificationMutex.RUnlock()

			if !verified {
				return &x402.FacilitatorBeforeHookResult{
					Abort:  true,
					Reason: "Payment must be verified before settlement",
				}, nil
			}

			// Check verification isn't too old (5 minute timeout)
			age := time.Now().Unix() - verificationTimestamp
			if age > 5*60 {
				verificationMutex.Lock()
				delete(verifiedPayments, paymentHash)
				verificationMutex.Unlock()

				return &x402.FacilitatorBeforeHookResult{
					Abort:  true,
					Reason: "Payment verification expired (must settle within 5 minutes)",
				}, nil
			}

			return nil, nil
		}).
		OnAfterSettle(func(ctx x402.FacilitatorSettleResultContext) error {
			// Hook 4: Clean up verified payment tracking after successful settlement.
			// Skip cleanup for the flows exempted above: the verify-time entry was
			// keyed by a different payload, or never written at all, so there is
			// nothing to delete here and any stale entry ages out via the 5-min TTL.
			if !skipsVerifyBeforeSettle(ctx.Requirements) {
				paymentHash := hashBytes(ctx.PayloadBytes)
				verificationMutex.Lock()
				delete(verifiedPayments, paymentHash)
				verificationMutex.Unlock()
			}

			if ctx.Result.Success {
				log.Printf("✅ Settlement completed: %s", ctx.Result.Transaction)
			}
			return nil
		}).
		OnSettleFailure(func(ctx x402.FacilitatorSettleFailureContext) (*x402.FacilitatorSettleFailureHookResult, error) {
			// Hook 5: Clean up verified payment tracking on failure too. Same
			// exemptions as OnAfterSettle.
			if !skipsVerifyBeforeSettle(ctx.Requirements) {
				paymentHash := hashBytes(ctx.PayloadBytes)
				verificationMutex.Lock()
				delete(verifiedPayments, paymentHash)
				verificationMutex.Unlock()
			}

			log.Printf("❌ Settlement failed: %v", ctx.Error)
			return nil, nil
		})

	// Set up Gin router
	gin.SetMode(gin.ReleaseMode)
	router := gin.New()
	router.Use(gin.Recovery())

	// POST /verify - Verify a payment against requirements
	// Note: Payment tracking and bazaar discovery are handled by lifecycle hooks
	router.POST("/verify", func(c *gin.Context) {
		bodyBytes, err := c.GetRawData()
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": fmt.Sprintf("Failed to read request body: %v", err),
			})
			return
		}

		var req VerifyRequest
		if err := json.Unmarshal(bodyBytes, &req); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": fmt.Sprintf("Invalid request: %v", err),
			})
			return
		}

		// Hooks will automatically:
		// - Track verified payment (OnAfterVerify)
		// - Extract and catalog discovery info (OnAfterVerify)

		// json.RawMessage is already []byte, so we can use it directly
		// This preserves the exact JSON without re-marshaling (important for v1/v2 compatibility)
		response, err := facilitator.Verify(
			context.Background(),
			[]byte(req.PaymentPayload),
			[]byte(req.PaymentRequirements),
		)
		if err != nil {
			log.Printf("Verify error: %v", err)
			var verifyErr *x402.VerifyError
			if errors.As(err, &verifyErr) {
				c.JSON(http.StatusOK, x402.VerifyResponse{
					IsValid:        false,
					InvalidReason:  verifyErr.InvalidReason,
					InvalidMessage: verifyErr.InvalidMessage,
					Payer:          verifyErr.Payer,
				})
				return
			}
			c.JSON(http.StatusInternalServerError, gin.H{"error": err.Error()})
			return
		}

		c.JSON(http.StatusOK, response)
	})

	// POST /settle - Settle a payment on-chain
	// Note: Verification validation and cleanup are handled by lifecycle hooks
	router.POST("/settle", func(c *gin.Context) {
		bodyBytes, err := c.GetRawData()
		if err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": fmt.Sprintf("Failed to read request body: %v", err),
			})
			return
		}

		var req SettleRequest
		if err := json.Unmarshal(bodyBytes, &req); err != nil {
			c.JSON(http.StatusBadRequest, gin.H{
				"error": fmt.Sprintf("Invalid request: %v", err),
			})
			return
		}

		// json.RawMessage is already []byte, so we can use it directly
		// This preserves the exact JSON without re-marshaling (important for v1/v2 compatibility)
		response, err := facilitator.Settle(
			context.Background(),
			[]byte(req.PaymentPayload),
			[]byte(req.PaymentRequirements),
		)

		if err != nil {
			log.Printf("Settle error: %v", err)

			// Check if this was an abort from hook
			if strings.Contains(err.Error(), "settlement aborted:") {
				// Return a proper SettleResponse instead of 500 error
				c.JSON(http.StatusOK, x402.SettleResponse{
					Success:     false,
					ErrorReason: strings.TrimPrefix(err.Error(), "settlement aborted: "),
					Network:     "", // Network not available in error case since we don't parse the raw JSON
				})
				return
			}

			c.JSON(http.StatusInternalServerError, gin.H{
				"error": err.Error(),
			})
			return
		}

		c.JSON(http.StatusOK, response)
	})

	// GET /supported - Get supported payment kinds and extensions
	router.GET("/supported", func(c *gin.Context) {
		// Get supported kinds - networks already registered
		response := facilitator.GetSupported()
		c.JSON(http.StatusOK, response)
	})

	// GET /discovery/resources - List all discovered resources from bazaar extensions
	router.GET("/discovery/resources", func(c *gin.Context) {
		limit := 100
		if limitParam := c.Query("limit"); limitParam != "" {
			fmt.Sscanf(limitParam, "%d", &limit)
		}

		offset := 0
		if offsetParam := c.Query("offset"); offsetParam != "" {
			fmt.Sscanf(offsetParam, "%d", &offset)
		}

		items, total := bazaarCatalog.GetResources(limit, offset)

		c.JSON(http.StatusOK, gin.H{
			"x402Version": 2,
			"items":       items,
			"pagination": gin.H{
				"limit":  limit,
				"offset": offset,
				"total":  total,
			},
		})
	})

	// GET /discovery/search - Search discovered resources using keyword matching
	router.GET("/discovery/search", func(c *gin.Context) {
		query := c.Query("query")
		if query == "" {
			c.JSON(http.StatusBadRequest, gin.H{"error": "query parameter is required"})
			return
		}

		resourceType := c.Query("type")
		limit := 0
		if limitParam := c.Query("limit"); limitParam != "" {
			fmt.Sscanf(limitParam, "%d", &limit)
		}

		items, _ := bazaarCatalog.SearchResources(query, resourceType, limit)
		if items == nil {
			items = []bazaar.DiscoveryResource{}
		}

		c.JSON(http.StatusOK, gin.H{
			"x402Version":    2,
			"resources":      items,
			"partialResults": false,
			"pagination":     nil,
		})
	})

	router.GET("/health", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{
			"status":              "ok",
			"evmNetwork":          evmNetwork,
			"svmNetwork":          svmNetwork,
			"casperNetwork":       casperNetwork,
			"cantonNetwork":       cantonNetwork,
			"facilitator":         "go",
			"version":             "2.0.0",
			"extensions":          []string{exttypes.BAZAAR.Key()},
			"discoveredResources": bazaarCatalog.GetCount(),
		})
	})

	// POST /close - Graceful shutdown endpoint
	router.POST("/close", func(c *gin.Context) {
		c.JSON(http.StatusOK, gin.H{
			"message": "Facilitator shutting down gracefully",
		})
		log.Println("Received shutdown request")

		// Give time for response to be sent, then exit
		go func() {
			time.Sleep(100 * time.Millisecond)
			if batchChannelManager != nil {
				log.Println("Shutting down — flushing voucher-store claims…")
				ctx, cancel := context.WithTimeout(context.Background(), 30*time.Second)
				defer cancel()
				if err := batchChannelManager.Stop(ctx, true); err != nil {
					log.Printf("Channel manager stop: %v", err)
				}
			}
			os.Exit(0)
		}()
	})

	// Start the server
	evmAddr := "(not configured)"
	if evmSigner != nil {
		evmAddr = evmSigner.GetAddresses()[0]
	}
	svmLabel := "(not configured)"
	if svmPrivateKey != "" {
		svmLabel = svmNetwork
	}
	casperLabel := "(not configured)"
	if casperPrivateKey != "" {
		casperLabel = casperNetwork
	}
	cantonLabel := "(not configured)"
	if cantonParty != "" {
		cantonLabel = cantonNetwork
	}
	evmLabel := "(not configured)"
	if evmPrivateKey != "" {
		evmLabel = evmNetwork
	}
	fmt.Printf(`
╔════════════════════════════════════════════════════════╗
║              x402 Go Facilitator                       ║
╠════════════════════════════════════════════════════════╣
║  Server:     http://localhost:%s                      ║
║  EVM Network:    %s                       ║
║  SVM Network:    %s                       ║
║  Casper Network: %s                      ║
║  Canton Network: %s                      ║
║  Address:    %s     ║
║  Extensions: bazaar                                    ║
║                                                        ║
║  Endpoints:                                            ║
║  • POST /verify              (verify payment)         ║
║  • POST /settle              (settle payment)         ║
║  • GET  /supported           (get supported kinds)    ║
║  • GET  /discovery/resources (list discovered)        ║
║  • GET  /health              (health check)           ║
║  • POST /close               (shutdown server)        ║
╚════════════════════════════════════════════════════════╝
`, port, evmLabel, svmLabel, casperLabel, cantonLabel, evmAddr)

	// Log that facilitator is ready (needed for e2e test discovery)
	log.Println("Facilitator listening")

	// Start server
	if err := router.Run(":" + port); err != nil {
		log.Fatalf("Failed to start server: %v", err)
	}
}

// WriteContractFrom ignores from: this signer holds a single address.
func (r *realFacilitatorEvmSigner) WriteContractFrom(ctx context.Context, _, address string, abiJSON []byte, functionName string, dataSuffix []byte, args ...interface{}) (string, error) {
	return r.WriteContract(ctx, address, abiJSON, functionName, dataSuffix, args...)
}
