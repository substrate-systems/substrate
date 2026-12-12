## Design

- Reuse the Home owner channel for one fixed `save_source` call. Set `detail: "full"` for the operational receipt. The cell registers `pasted-text` on the first new Source. Use a fixed title and a generated slug that carries no user input. Keep the paste in the body of a bounded, uncached request.
- Reuse the cell's durable receipt and verified payload deduplication. An existing Source can match a paste without taking its kind or title. The writer owns normalisation and redaction. Home reads typed receipt fields and shows the bounded user warnings in the receipt. It withholds operational diagnostics.
- Scope each save to one tenant and 16 KiB. At the 10,000-tenant product target, one indexed tenant rate-limit write protects the existing one-call channel. A Source save answers only after its files commit, so the paste save has its own 15-second cell deadline instead of the 5-second deadline of Home's reads. A slower answer returns `unknown` and is never retried. Check the writer's warm receipt time against that deadline on the existing 8,000-page fixture with a populated paste folder. The writer still lists the paste folder to allocate a name; the deadline covers that at this size.
- Bookmarks need a writer-side check on decoded URLs and an applied-provenance receipt with bounded lookup. The current writer can store an encoded credential. Home checks literal schemes and parses the trimmed body with the Viewer’s Markdown parser to reject web addresses and raw HTML before sending a paste.

## Release

Run the owner flow with a disposable database and cell boundary, and check the real writer on a disposable vault. Release after the writer's warm receipt fits the paste deadline on that fixture. Use the normal web deployment when authorised. Revert the web change to remove paste intake. Saved Sources remain in the owner's vault.
