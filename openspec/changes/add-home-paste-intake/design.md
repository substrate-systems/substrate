## Design

- Reuse the Home owner channel for one fixed `save_source` call. Set `detail: "full"` for the operational receipt. The cell registers `pasted-text` on the first new Source. Use a fixed title and a generated slug that carries no user input. Keep the paste in the body of a bounded, uncached request.
- Reuse the cell's durable receipt and verified payload deduplication. An existing Source can match a paste without taking its kind or title. The writer owns normalisation and redaction. Home reads typed receipt fields and shows the bounded user warnings in the receipt. It withholds operational diagnostics.
- Scope each save to one tenant and 16 KiB. At the 10,000-tenant product target, one indexed tenant rate-limit write protects the existing one-call channel. Use the existing 8,000-page fixture with a populated paste folder to test the five-second cell deadline. The writer must allocate a new Source without enumerating that folder.
- Bookmarks need a writer-side check on decoded URLs and an applied-provenance receipt with bounded lookup. The current writer can store an encoded credential. Home checks literal schemes and parses the trimmed body with the Viewer’s Markdown parser to reject web addresses and raw HTML before sending a paste.

## Release

Run the owner flow with a disposable database and cell boundary, and check the real writer on a disposable vault. Release after the writer meets the allocation and latency requirements. Use the normal web deployment when authorised. Revert the web change to remove paste intake. Saved Sources remain in the owner's vault.
