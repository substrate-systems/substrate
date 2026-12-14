# Paste text into Home

## Why

Adding a small piece of text to Evermatter requires an assistant or a file. Home already has a place to add material and a channel to the owner's cell.

## What changes

- Add a text field beside the file picker. Save its contents as a Source on the owner's cell.
- Show saved, already saved, and unconfirmed outcomes. Tell the owner when the writer reports warnings.
- Keep the existing file custody and filing flow. Defer bookmarks until the writer can validate URL credentials before writing and bound URL lookups.

## Capabilities

### Modified capabilities

- `exomem-home` gains bounded text intake and a Source receipt.

## Impact

Home adds one browser route and reuses the existing owner channel and Source writer.
