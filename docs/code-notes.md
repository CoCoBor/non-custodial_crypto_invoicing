# Code notes

Facts that used to live in code comments (ticket arch-6, 2026-12-08) and are not already in `docs/domain.md`. The code keeps only `// WHY:` comments for traps that could lose money or data or break a protocol or security rule (`// DECISION:` in tests), enforced by the lint rule `architecture/comment-policy` (see "Checks" in `docs/domain.md`). Everything else is here, by module, then by function or constant. Read the code first; these notes say why a number or rule is what it is.

Marks as in `docs/domain.md`: ✅ verified by a run (cited) · 📄 cited source · ⚠️ copied from a comment, not re-verified.

## src/chains

### blockbook.ts
- `MAX_PAGES` (50): a deposit sees a handful of payments; a longer listing is more likely a broken or hostile reply than a real history. Any page failing makes the whole listing `undefined`. ⚠️
- `blockTime`: unix seconds, the block's time, or for a mempool transaction the time this Blockbook first saw it. ⚠️
- A failed call logs the status and up to 300 characters of the body (e.g. `400 {"error":"-26: txn-mempool-conflict"}`); the `/sendtx/` body (a signed transaction) is never logged. ⚠️

### evm-payments.ts
- `ethereumSpecific.status`: 1 success, 0 failed, −1 pending. A failed transaction pays nothing. Coin a contract sends to the deposit (an exchange's wallet) counts only when the indexer records internal transfers. ⚠️
- `MAX_PAGES` (50): as in blockbook.ts. ⚠️

### evm.ts (`EVM_CHAINS`)
- `maxGasPrice`: ETH 500 gwei, BSC 100 gwei. A suggested price above it means the node is broken: the payout waits instead of paying it. ⚠️
- `lostAfterBlocks`: ETH 20 (about 4 minutes at 12 s blocks), BSC 64 (under a minute at 0.75 s blocks, about 3 minutes at 3 s). ⚠️

### monero-address.ts
- Monero base58 is not Bitcoin's: the bytes are cut into 8-byte blocks, each encoded on its own into 11 characters (a shorter last block into fewer, `ENCODED_BLOCK_CHARS`), so leading zero bytes are not special. ⚠️
- `MAINNET_PREFIXES`: 18 standard, 42 subaddress, 19 integrated (each one varint byte), from `src/cryptonote_config.h` (`CRYPTONOTE_PUBLIC_*_BASE58_PREFIX`). Testnet uses 53/54/63, stagenet 24/25/36. ⚠️
- No env import: `src/config/env.ts` uses this file. The same holds for `tron-address.ts`. ⚠️

### tron-tx.ts
- Wire format: protobuf (java-tron `protocol/core/Tron.proto` and `contract/*.proto`); only the fields used are written. txID = sha256(raw_data bytes); the signature is secp256k1 over the txID: r ‖ s ‖ (recovery id + 27). ⚠️
- TaPoS (`RefBlock`): a transaction is valid only on a chain holding its reference block. `ref_block_bytes` = bytes 6–8 of the block number, `ref_block_hash` = bytes 8–16 of the block id. ⚠️
- `bandwidthBytes`: java-tron charges the serialized transaction plus 64 bytes per contract for its result (`MAX_RESULT_SIZE_IN_TX`). ⚠️

### tron-api.ts
- java-tron reports most errors as HTTP 200 with an `Error` field (read as `undefined`); "not found" is `{}`, returned as is. ⚠️
- `MAX_INDEX_PAGES` (10): more pages count as a listing that may be incomplete. The TronGrid-style index (`/v1/accounts/{address}/transactions/trc20`) lists incoming transfers only. ⚠️

### solana-payments.ts
- `MAX_SIGNATURES` (100): more transactions at one address mean the list may be incomplete. The node lists newest first; payments are returned oldest first. ⚠️

## src/transactions

### btc.ts
- Coinbase outputs can't be spent until 100 blocks deep. ⚠️
- `WIDEST_OUTPUT_SCRIPT_LENGTH` (34, P2WSH/P2TR): a payout's outputs are not all known when the estimate is made (a swap pays NEAR's deposit address). ⚠️
- `sentByBtcTransaction` (and `sentByLtcTransaction`) read a confirmed payout back from its own bytes: the first output is the destination, the second (if any) the platform fee, the order `prepareBtcPayout` / `prepareLtcPayout` build. ⚠️

### ltc.ts
- `MIN_RELAY_FEE_PER_KB` and the dust relay fee follow Litecoin Core (`DEFAULT_MIN_RELAY_TX_FEE` in validation.h, `DUST_RELAY_TX_FEE` in policy/policy.h); Litecoin's dust fee is 10× Bitcoin's. Blockbook's estimate was seen at 997 < 1,000 litoshi/kB, so it is raised to the relay minimum. ⚠️
- `MAX_FEE_PER_KB` (1,000,000 litoshi/kB, 1,000 per byte): far above normal fees; a higher estimate means the API is broken, so the payout waits. Blockbook's `"-1"` (no estimate yet) reads as unavailable. ⚠️
- `getLtcDustLimit`: (output size + 148, the spending size Core assumes) × dust relay fee. `P2PKH_INPUT_SIZE` 148 = outpoint 36 + script length 1 + script up to 107 + sequence 4; the real size can be up to ~2 bytes smaller per input. ⚠️
- `isValidLtcAddress`: mainnet `L…`, `M…`, `ltc1…`; MWEB (`ltcmweb1…`) is refused because a normal transaction can't pay it. ⚠️
- `getLtcUtxos` leaves out unconfirmed and immature coinbase outputs: spending them can fail. A platform fee below dust is dropped and the merchant gets it (as BTC). ⚠️

### evm.ts
- The gas wallet's nonce is read at `"pending"`, so top-ups for other payouts still in flight are counted. ⚠️
- The sweep is signed and saved with the transfers at the next nonce, so it can only run after them. A top-up (a plain value transfer) can revert only if the deposit has code. ⚠️

### sol.ts
- `MIN_PRIORITY_FEE` (50,000 micro-lamports per compute unit) is a floor: most blocks accept 0, so it is what a normal day costs; the 75th-percentile estimate wins only when the network is busy, and a cap stops a broken estimate from overpaying. The compute unit limit is charged even if the transaction uses less. ⚠️
- `SOL_PAYOUT_COMPUTE_UNITS` 1,500 (2 compute-budget + up to 2 transfers; a mainnet simulation on 2026-11-09 used 600). `TOKEN_PAYOUT_COMPUTE_UNITS` 100,000 (2 compute-budget + up to 2 create-if-missing + 2 transfers; simulation 30,664 with both accounts created and a close). ⚠️
- `DEFAULT_LOST_MARGIN_BLOCKS` 150: about 60 s of 400 ms blocks. ⚠️
- `u64Number`: Solana sends u64 values as JSON numbers; above 2^53 a JS number loses digits silently, and zod 4's `int()` rejects those. ⚠️
- Preflight stays on: a transaction that would fail is refused before it costs a fee. ⚠️
- `checkWallet`: a payout address must be a normal wallet (no account yet, or one the System Program owns); a token or program account would take the money and nobody could move it. The gas wallet must also keep its own rent minimum, or Solana refuses the transaction. ⚠️

### ton.ts
- One payout is one transaction with two messages, both with send mode +2 (ignore errors): message 1 pays the receiver an exact amount, fee on top (mode 1 + 2 = 3); message 2 sends the platform everything left (mode 128 + 2 = 130): the fee plus the unused fee budget, and any money that arrived after signing. ⚠️
- A deposit address has no code until its first payout, which deploys the W5 wallet (code rides along in the external message). The deposit pays its own fees. ⚠️
- `TON_PAYOUT_FEE` (5,000,000 nanoton): toncenter's fee estimator on 2026-11-10 gave about 1,300,000 for a first payout (deploy + two messages) and about 700,000 for a deployed wallet. ⚠️
- `TX_LIFETIME_SECONDS` 300, measured on the chain's clock (`account.chainTime`), not ours. ⚠️
- `RECENT_TX_LIMIT` 20 (a deposit has few transactions); `PAYMENT_LIST_LIMIT` 100 (a full page counts as possibly incomplete). ⚠️
- `parseTonAddress`: only the `EQ…`/`UQ…` forms (they carry a checksum; raw `0:…` has none), mainnet, workchain 0. One account has both forms, so `sameTonAccount` compares parsed addresses, never strings. ⚠️
- `readW5Data`: signature allowed (1 bit), seqno (32), wallet id (32), public key (256), extensions. `readDepositWallet` refuses a deployed deposit that does not run exactly our W5 code with our key. ⚠️
- `tx.out` holds the external message hash (known before sending); `tx.raw` holds what is needed to resend it, to know when it expires, and to check what it paid. ⚠️
- A deposit's seqno going down means the wallet was deleted and deployed again: logged for a person. ⚠️

### ton-jetton.ts
- How a jetton moves: each owner has one jetton wallet per master (`get_wallet_address`); the owner sends its jetton wallet a `transfer` carrying TON for fees; that wallet sends `internal_transfer` to the receiver's jetton wallet (deploying it if needed), which credits the tokens, notifies the receiver if `forward_ton_amount` > 0, and sends unused TON as `excesses` to `response_destination`. `internal_transfer` is always bounceable. ⚠️
- A payout that topped up names the gas wallet as `response_destination`, and its last transfer carries all TON left at the deposit, so the unused TON returns as `excesses` (recorded as `gas_sweep`). Without a top-up (or a payout saved before fix ticket F) the deposit keeps it. ⚠️
- `queryIdOf` = seqno × 16 + index: unique per deposit, since each signed message has its own seqno. An owner's jetton wallet address never changes, so it is cached. ⚠️
- `GAS_WALLET_TX_LIMIT`, `DEPOSIT_TX_LIMIT` (100): the gas wallet tops up every jetton payout, and the deposit receives every payer's transfer notification, so both histories are long. ⚠️

### tron.ts
- `DEFAULT_LOST_MARGIN_MS` 60,000: 20 blocks of 3 s, room for a provider's nodes at different heights. `MAX_LISTED_PAYMENTS` 100: a full list counts as possibly incomplete. `SWEEP_LIFETIME_MS` 2 minutes: nothing waits for a sweep, so one that can't land soon is given up sooner. ⚠️
- Bandwidth: a transaction uses the free allowance only if all its bytes fit; otherwise it burns them all (`bandwidthBurn`). The size is measured on a throwaway signed copy (`SIZE_PROBE_KEY`, a key nobody holds), with the whole balance as the amount, since the amount's varint length changes the size. ⚠️
- Activation: creating an account by a transfer burns `getCreateAccountFee` instead of bandwidth, plus `getCreateNewAccountFeeInSystemContract` (1 TRX on mainnet, 0 on the local node). An address that never received TRX answers `{}`. ⚠️
- Simulation (`transferEnergy`): a revert still answers `result: true`, with a message and `ret: FAILED`. The payer-pays estimate simulates a zero transfer from the platform to itself, which writes the same storage as a transfer to a receiver already holding the token. ⚠️
- The sweep's "none" decision is saved, so a later call answers the same. ⚠️

### xmr.ts
- Deposits are subaddresses of account 0 of one platform wallet; the invoice stores only the index. Wallet error −2 = address not in wallet (`wallet_rpc_server_error_codes.h`). ⚠️
- `NORMAL_LOCK_BLOCKS` 10 (`CRYPTONOTE_DEFAULT_TX_SPENDABLE_AGE`): a payout waits for outputs that unlock within the normal 10 blocks; an output locked longer is left behind rather than holding the payout up for good. ⚠️
- A pool transaction the node saw a double spend of (`double_spend_seen`) may never be mined: not listed. ⚠️
- Monero refuses a zero-amount destination, so at a 0% fee there is no platform output. The outputs are read twice and must agree, so the transaction spends exactly them and owes no change. ⚠️

## src/invoice

### price.function.ts
- `getTicker` returns bid, ask and volume as bigints scaled by 36 decimals; the weighted midpoint is rounded half up once, on the final result. ⚠️
- `withoutOutliers`: a ticker exactly at the limit is kept; an even count's median is the mean of the two middle midpoints (kept in whole bigints by doubling bid + ask). ⚠️
- Exchange reply quirks: Kraken `v[1]` is the last 24 hours (`v[0]` is today); the XT reply's `k` is the ask (`a` is the last trade); two sources' replies carry no market name (the request URL sets it); every other source must name the configured market. ⚠️
- `getPrice(coin, coin)` = "1" is a same-asset conversion; it does not mean USDT equals USD. ⚠️

### fx-rates.ts
- `FX_REFRESH_MARGIN_MS` 6 hours: fetch again no later than this before a rate would be refused, so failed fetches get that long of retries. currency-api carries only the rates' date, so its rates count as published at that day's start (UTC). ⚠️

### invoice.watcher.ts
- Pass order: open invoices, then closed ones still watched (listed before the open ones are handled, so an invoice that closes in this pass is watched from the next), then work after payouts (listed last, so a payout proven in this pass starts its work at once). One invoice failing does not hold up the others. ⚠️
- `updatePayingOut`: the status read earlier may be stale (saving a checkpoint moves it to processing), so each paying-out status is tried, the one read first. ⚠️

### closed-watch.ts
- `LOOK_EVERY_MS` 5 minutes: each look is a chain lookup and late money is not urgent; a route in flight is looked at every pass. ⚠️
- Old records: a swap saved before ticket 15 refunded elsewhere, not to this deposit; a route's `swept` saved before fix ticket H leaves out a swap deposit, so it is read from the transfers; invoices closed before `watch_version` existed have no such field. ⚠️

### swap-payout.ts
- `QUOTE_ATTEMPTS` 3. `sameTxid` compares hex hashes without case or `0x` (providers and indexers differ); other forms (base58, base64) exactly. ⚠️
- A delivery in XMR is `unverifiable`: only the sender can prove what a Monero transaction paid to an address outside our wallet, and the provider gives no proof. ⚠️
- `DEFAULT_SWAP_MAX_LOSS_BPS` 50: the merchant's max loss when neither the invoice nor the merchant has one (spec story 28). ⚠️

## src/swap

### exolix.ts
- Exolix reads amounts through a float (0.123456789012345678 ETH came back as 0.12345678901234568), so its echo of the amount may differ in the last digits. ⚠️
- `STATUS_MAP`: `overdue` means Exolix gave up waiting for the deposit while ours was already sent (a person must ask Exolix); `refund` means a refund is under way. `hashOut` is the delivery while Exolix sends, and the refund's transaction once it refunds. There is no start hint: Exolix watches its deposit address itself. ⚠️
- An empty API key turns Exolix off: it serves no pair, but swaps already open are still followed. ⚠️

### near.ts
- `QUOTE_DEADLINE_MS` 24 hours: a deposit that lands after the deadline is refunded to `refundTo` (the invoice's deposit address). `MIN_SWAP_TIME_LEFT_MS` 4 hours: the deposit transaction must still be mined and seen before the deadline. ⚠️

## src/config, src/crypto, src/scripts

### config/env.ts
- `env.ts` can't import `transactions/ltc.ts` or `transactions/ton.ts` (they import env), so it repeats their address rules (`litecore.Address.isValid` on livenet; TON `EQ…`/`UQ…` only). Keep each pair equal. ⚠️
- Sealed secret format: `<keyVersion>.<iv>.<authTag>.<ciphertext>`, each part base64; AES-256-GCM with a 12-byte IV and a 16-byte tag. `formatSealedSecretForEnv` (crypto/sol.ts) writes it. ⚠️
- Optional settings let the server start without them: payouts of that coin wait with a review note until they are set (BSC and Tron platform addresses, the gas wallets, XMR's platform address); without `MONERO_WALLET_RPC_URL` XMR invoices can't be created; without `MONERO_DAEMON_RPC_URL` XMR payer-pays is refused. ⚠️

### crypto/*.ts (deposit and gas wallet keys)
- Keys are kept in forms wallets import, so stuck funds can be moved by hand if the payout code fails: Solana base58 of 64 bytes (seed then public key; Phantom and Solflare import it); TON a 24-word TON mnemonic (TON's own scheme, not BIP39; Tonkeeper and MyTonWallet show the same W5 wallet). ⚠️
- EVM and Tron share one secp256k1 key scheme: a Tron address is 0x41 + the same 20 bytes, in base58check. ⚠️

### scripts/create-*-gas-wallet.ts
- Each refuses to run when its key is already set: replacing it would lose access to the coin in the current wallet. The raw key or mnemonic is never printed. ⚠️
