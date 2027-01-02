## 1. Contract

- [ ] 1.1 Copy `upload-page-v1.json` after the Evermatter change has merged, and add it to the drift check; copy it again after the change that answers `used` to every second send
- [x] 1.2 Test the answers, sentences, times and headers against the copy, with no second list in code
- [ ] 1.3 Copy the file in `Dockerfile.exomem-gateway`, list it as product in `.github/quality.yml`, and build the gateway's bundle and image in a pull request's checks

## 2. Pass

- [x] 2.1 Make and open the pass; test a changed byte, an ended pass, another key and another origin
- [x] 2.2 Send it beside the route capsule; remove the header from what clients send, on every route
- [x] 2.3 The setting: absent, `off`, cell ids, `all` and a value that cannot be read; a pass from before still opens

## 3. Send and read

- [x] 3.1 Take the page token on `POST /upload` and `GET /upload/send/status`
- [x] 3.2 Answer in the contract's form before and after the first byte, also when the server is full or draining
- [x] 3.3 Places, read pool and rate limit of their own; a page request gives the server's own place back after admission (test with more than 16 sends)
- [x] 3.4 Times: 60 silent seconds, one hour in all, no 408, and today's limits for every other route

## 4. Page

- [x] 4.1 Build the page from the contract copy, with the limit from the cell's answers
- [ ] 4.2 Test it in a real browser at phone width: send, cut, ended link, second link in one tab, no server, too large

## 5. Release

- [ ] 5.1 The chart with the two routes, the setting and the edge's 3,720 seconds is live, with one test cell named
- [ ] 5.2 Outcome check on the test memory from a phone (design, "Outcome check")
- [ ] 5.3 The setting says `all`, after the cells answer `used` to a second send while the link's first file is held
- [ ] 5.4 Evermatter's spec and its page follow D6's rule for a send without an answer, or one line of the contract holds it for both, also where that spec says that both pages show the server's text unchanged (owner: the Evermatter half)
