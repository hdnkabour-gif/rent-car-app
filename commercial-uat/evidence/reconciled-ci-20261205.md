# Exact-base CI evidence (not new runs)
Run 46768580979, job 143075793023, HEAD a7d05d65d86ea9ca3c74ed626213a7a21b82fc57, SUCCESS. Reviewed source at exact HEAD. Existing UAT evidence remains separate.

```text
2026-12-01T23:20:28.5035886Z      ✓ cash of the day: every movement carries its direction whatever the method; the till only moves for cash 653ms
2026-12-01T23:20:28.5037222Z      ✓ two refunds of the same overpaid amount sent at the same instant: exactly one goes through 636ms
2026-12-01T23:20:28.5038700Z      ✓ the accountant CSV is signed by direction and reconciles with the report, the cash day and the balances 687ms
2026-12-01T23:20:28.5058231Z      ✓ same accounting day, transfer: refund then reversal, deposit returned separately — all four views agree 704ms
```

Reconciliation: RC-UAT-15: RC15 actual 900→600 and repeated refund rejected; exact-base CI transfer direction −1, reversal +1, signedCash0; concurrent refund one201/one409
