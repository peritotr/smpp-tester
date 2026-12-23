# Changelog

## 1.17.3

- **Late deliver_sm_resp.** *deliver_sm_resp delay (ms)* and *for %* in the Load test and the Routing test: the client answers DLRs that many ms late, to test whether the platform resends a DLR whose deliver_sm_resp did not come within its timeout. Only the first DLR for a message_id is answered late; a resend of it is answered at once. 0 (the default) answers at once as before
- A resent DLR (same message_id again) is counted as *DLRs resent by the platform*, not as an unmatched DLR, and is written to the DLR CSV like every DLR. The report shows how many DLRs were answered late and how many were resent, per client in the routing report

## 1.17.2

- **DLRs lost from the CSV at the end of a test.** When a test ended, the records were closed while the sessions were still being unbound, so a DLR arriving in that moment got its deliver_sm_resp but never reached the DLR CSV. Now the DLR line is put in the CSV writer before the deliver_sm_resp is sent, the records are closed only after every session has closed (unbind answered, at most 3 s), and a DLR that still arrives after that is left unanswered, so the platform sends it again instead of losing it. The totals are taken at the same moment, so they match the CSV
- **DLR idle limit.** *DLR idle limit (s)* in the Load test and the Routing test ends the DLR wait once no DLR has arrived for that long; with it, a *DLR wait* of 0 means no fixed limit. The sessions stay bound until then. The report shows the setting, and the events say when the idle limit ended the wait
- **Routing test: every client binds first.** The clients bind, and traffic starts on all of them together once every client is bound (or has failed to bind); the events log each client's binds and "N of M clients bound; traffic starts"

## 1.17.1

- **validity_period and schedule_delivery_time** in the Single test, the Load test and the Routing test: free text in SMPP 3.4 format, absolute `YYMMDDhhmmsstnnp` (e.g. `261231235959000+`) or relative `YYMMDDhhmmss000R` (e.g. `000001000000000R` = 1 day). Sent exactly as typed, in every part of a long message; empty = not sent (as before). A value that does not look like SMPP 3.4 is marked but still sent, so a wrong value can be tested too
- The vendor simulator shows both fields in *Vendor messages* (details and CSV export)

## 1.17.0

- **Long messages in parts.** A text longer than one SMS is split into parts: GSM-7 160 septets in one part, 153 per part (an extension character such as € counts 2 and is never split); UCS-2 70 characters, 67 per part (a surrogate pair is never split). Each part is its own submit_sm with a UDH (8-bit reference `05 00 03`, the default, or 16-bit `06 08 04`), or with the SAR TLVs (0x020C / 0x020E / 0x020F). The reference goes up by one per message; all parts of a message go on the same session, in order. *message_payload* keeps the old behaviour: one submit_sm with the whole text and sm_length 0
- *Long messages* and *Encoding* in the Load test and the Routing test; the encoding, character count and number of parts are shown under the text. The end-to-end marker always goes whole in the last part
- TPS counts submit_sm PDUs (parts); the live rate and the report also show messages per second. The report lists messages sent, submit_sm sent (parts) and parts accepted. A *total* run sends that many messages
- Submits CSV: new columns `client_ref`, `msg_ref`, `part_seq`, `part_total`, `data_coding`, with the message_id of every part. The per-message records summary adds DLRs per message, long messages with every part's DLR, with missing part DLRs and without any
- Vendor simulator: puts the parts back together (UDH 8/16-bit or SAR) before the end-to-end and routing checks, and counts parts, reassembled messages, text and data_coding as sent, duplicate, out-of-order and incomplete parts (in the routing report under *Received*, and in the simulator status line). Every part still gets its own message_id and DLR

## 1.16.1

- **Failover after a reject.** When one vendor rejects a submit (an error set with *submit_sm errors*, or its TPS limit) and the same message then arrives at another vendor, that vendor counts it as **Failover**, not Misrouted, even without *Backup for*. The vendors match the message by its end-to-end marker. The routing report shows how many of a vendor's failovers came after a reject on another vendor
- *Backup for* still covers failover while a vendor is down. A message for another vendor's prefix that no vendor rejected stays a misroute

## 1.16.0

- **Vendor submit_sm errors.** The vendor simulator and every routing vendor can answer submit_sm with an error status on purpose: OK, SYSERR (0x08), MSGQFUL (0x14), THROTTLED (0x58), SUBMITFAIL (0x45) or any hex value, for a share of submits (100 % = hard failure) or for the next N submits and then OK. Rejected submits get no message_id and no DLR, and do not count as received messages
- Changed while the vendor runs (*Apply*), also during a routing test, without restarting the vendor; every change is in the events. Routing vendors keep the setting and use it when they start
- Each vendor counts its submit_sm_resp per command_status: in the live vendor table, in the routing report (new *submit_sm_resp* column), in the simulator status line, in `GET /metrics` (`submitRespByStatus`) and in the `[metrics]` log line

## 1.15.0

- **Retry throttled submits** (on by default, was *Slow down and retry on throttle*). A submit answered with ESME_RTHROTTLED (0x58) or ESME_RMSGQFUL (0x14) is now sent again as the same message (same text, recipient and end-to-end marker, new sequence number) after 200, 400, 800 … ms with ±20 % jitter, up to *max wait* (5 s). Until 1.14.0 the tester only counted the throttle and sent a new message in its place. *First wait*, *max wait* and *max retries* (0 = until the test ends) are in the load test options; the sending rate still slows down while throttles come in
- Retries wait in the engine, not on a session, so they carry on across a reconnect and may go out on another session
- The failed submits CSV has one row per throttled submit with its final outcome: `ok_after_retry` (with message_id) or the last error code when it ran out of retries or the test ended. New columns `attempts` and `first_sent_utc`; `retried` is 1 when attempts > 1. Each attempt is still in the per-message submits CSV
- A throttled submit that is not retried any more (max retries, or still throttled 15 s after the test time) now counts as an error with its code

## 1.14.0

- **Reconnect.** A session that is lost during a test (TCP close, unbind from the platform, or no enquire_link_resp) binds again after 1, 2, 4 … s with ±20 % jitter, up to *max backoff* (default 30 s). *Max attempts* 0 means keep trying until the test ends. On by default; *Reconnect lost sessions* in the load test options. Routing test clients reconnect the same way
- The run carries on where it stopped: messages not sent yet wait for a bound session (a *total* run still sends its full count), and the DLRs still expected stay expected, so a DLR that comes after the reconnect is matched as usual
- Every disconnect and reconnect is in the events with its UTC time and reason; each failed reconnect attempt is logged with its error. The engine now sends its own enquire_link (every *enquire_link* seconds) and treats a missing response within `enquireTimeout` (10 s) as a lost session
- **Failed submits.** One CSV row per failed submit: UTC send time, system_id, session, bind (`session#bind`, so 3#2 is session 3 after its first reconnect), sequence number, client ref (the end-to-end marker, or worker-counter), recipient, result, command_status, response time (UTC and ms) and message_id. Download from the report (*Failed submits ↓*); written for every test, also without per-message records
- Results: the ESME code (e.g. `ESME_RTHROTTLED`), `timeout`, `session_closed` and `late_resp`. A submit is a `timeout` only if its session stayed bound for the whole response limit and no submit_sm_resp came; if the session closed first it is `session_closed`. A submit_sm_resp that comes after the timeout adds a `late_resp` row with its message_id (and, if it was accepted, its DLR is still expected)
- The report counts each result, disconnects and reconnects, and a run where every session is gone for good (reconnect off or out of attempts) now stops sending instead of waiting

## 1.13.3

- Fix: the per-message records summary at the end of a test held every submit of the run in memory. A long high-TPS run (tens of millions of messages) ran the load engine out of memory while "Summarising the per-message records…", even with the larger heap of 1.13.2. The rows are now spread over temporary bucket files by message id (about a million messages per bucket) and checked one bucket at a time, so memory stays flat however long the run. Same results as before; small runs still use one pass in memory. On a long run the summary takes a while (roughly 15 s per million messages)

## 1.13.2

- Fix: when the platform kept answering with a throttle error (MSGQFUL / THROTTLED), a test kept retrying those messages after its time was over and never ended, so the page stayed on *Sending*. Retries now stop 15 s after the test time (`retryGrace`); the messages left are counted (`retryDropped`) and named in the events
- Fix: in the routing test, a client or vendor process that ended unexpectedly (for example out of memory) left the test waiting for ever. That client now ends with an error, the vendor is reported in the events, and the test finishes
- The test processes (load engine, vendors, worker threads) get a larger heap: half the machine's memory, 2–16 GB, or `SMPP_TESTER_HEAP_MB`. Node's default of about 4 GB ran out in long high-TPS runs. A crash because of memory is named as such ("it ran out of memory")

## 1.13.1

- Fix: a load test over several worker threads where no session could bind (for example a wrong or empty password) showed the error, then switched to *Waiting for responses and DLRs…* and stayed there, so the page looked stuck and a new test could not be started. The error now stays and a new test can start right away

## 1.13.0

- **Duplicate DLR variants.** The single *Duplicate DLR %* is now three shares per vendor: *exact* (1.12.0 behaviour), *new done date* (same id, stat and err; done date one minute later, since the SMPP done date has minute resolution) and *UNDELIV* (same id, stat UNDELIV, err 001, message_state 5, done date one minute later; only for messages whose first DLR was DELIVRD). *Duplicate after (ms)* is shared. One message gets at most one duplicate; the shares may add up to 100% at most. Delivery is as in 1.12.0: normal DLR queue, waits for a bind, retried, kept on disk across a vendor stop/restart. A 1.12.0 *Duplicate DLR %* setting becomes the exact share
- The settings are visible before and after the run: the vendor start line in the events (e.g. `DLR after 10000 ms, dup exact 1% / done+1m 1% / UNDELIV 1% after 30000 ms`) and the vendor's *Behaviour* in the report
- Vendor table in the routing report: *Duplicate DLRs sent / confirmed* per variant, and a **Duplicate DLRs ↓** CSV per vendor: message_id, variant, original and duplicate stat / err / done date, sent and confirmed UTC, system_id, session. The old *Duplicates* column (the same submit received twice) is now called *Duplicate submits*; a *Failover* column shows the messages a vendor got for prefixes it is the backup for
- Per-message records (client side): **Status changed after first DLR** and **Done date changed after first DLR**, in red when not 0; the duplicates CSV gets the done dates and both flags
- `tools/mini-router.js`: `passVendorDups` forwards a vendor's second DLR for the same id to the customer

## 1.12.0

- **Duplicate DLRs on purpose**: new vendor settings *Duplicate DLR %* and *Duplicate after (ms)*, in the vendor panel and per vendor in the routing test (off by default). After a DLR is confirmed, that share of messages gets the same DLR again (same id, stat and dates) after the set delay. The duplicate goes through the normal DLR queue: it waits for a bind, is retried and is kept on disk across a vendor restart. A duplicate never gets a duplicate of its own. The vendor panel, `/metrics` (`dlr.duplicatesSent`) and the routing report show how many were sent

## 1.11.1

- Routing test: the vendors now keep pending DLRs on disk, like the single vendor already did. A vendor stopped with *Stop vendors* (or the whole tester restarted) sends the DLRs it still owed once it is started again and the platform binds. Before, they were lost with the vendor process. *Stop vendor* on one vendor during a test was not affected: that only closes the port and the DLRs stay in memory

## 1.11.0

- **Per-message records** (load test and routing test, on by default: *Record every submit and DLR*): one row per submit with the message_id from submit_sm_resp, and one row per DLR received with receipted_message_id (TLV and text `id:`), message_state, stat, err, submit/done date, addresses, session, UTC ms. Written gzipped in a background thread, so the send rate holds (20,000 TPS with DLRs on 2 vCPU)
- After the test the report shows submits, accepted, DLRs, distinct DLR ids, **messages with more than one DLR** (each arrival with time, stat and session, matched to its submit), accepted messages without a DLR and DLRs matching no submit; every list downloads as CSV. In a routing test per client
- `tools/mini-router.js`: `DUP_DLR_EVERY` sends some DLRs twice

## 1.10.2

- Routing test: each vendor now has a **Stop vendor / Start vendor** button right next to its bind state, beside *Stop vendors* (before, the button was only in the last, unlabelled column of the live vendor table). The live table column is labelled *Stop / start*

## 1.10.1

- Step test over several worker threads: step events and the step list in the report show the test's TPS, not one worker's share (1.10.0's release build stopped on this test, so it has no server image)
- `SMPP_TESTER_WORKERS` environment variable: default number of worker threads when the test does not set one

## 1.10.0

- **Worker threads** for the load test: the sessions and the target TPS are split over several threads (CPU cores), each with its own sessions and rate control. Setting *Worker threads*, 0 = automatic (one per core but one, at most one per session, at most 8). The threads start together; per-second figures, totals and latency percentiles are merged from their histograms; DLRs are matched to submits across threads, so a DLR that arrives on another thread's bind still counts with its latency
- **Two latencies** instead of one: *server response* (submit_sm written to the socket → its response read) and *client queue* (queued → written). The window advice uses the server figure. Report, live view and CSV show both
- **Event loop** delay p99 and busy share per second, in the live view, the report and the CSV. When sending stays below the target while the test machine's event loop is saturated (busy > 90% or delay p99 > 50 ms for 3 s), the test says the machine is the limit instead of advising a bigger window
- Faster engine: submit_sm_resp, deliver_sm and enquire_link are decoded from the bytes instead of through the SMPP library's PDU objects. On a 2 vCPU machine, 20,000 TPS with DLRs used 3.0 CPU seconds instead of 6.9 for the same run; 35,000 TPS with DLRs ran at ~15% of one core
- Token bucket carries up to 200 ms of permits (before 20 ms), so a short stall is made up afterwards
- Backpressure: when a socket's buffer is full, that session takes no new messages until it drains
- *DLR receiver binds*: optional extra receiver binds that only take DLRs (the sending binds then bind as transmitters)
- Desktop app: packaged without asar so worker threads load from plain files

## 1.9.2

- Routing test, **content check**: every message at a vendor is checked for an intact marker, the exact text that was sent and the same `data_coding`. The report shows per vendor the counts (intact, no marker, broken marker, text changed, `data_coding` changed), also when they are zero, with examples; any of them fails the test
- **Evidence CSV per vendor**: one row per message received (vendor message_id, recipient, sender, marker, submit and receive time, end-to-end ms, `data_coding`, check results), downloadable from the report, to compare with the platform's records without backend access
- **Failover**: vendors can be the backup for other prefixes; a vendor can be taken down and brought back during the test while the others keep running. The report shows per outage how fast the prefixes moved to the backup and back, and backup traffic is not counted as misrouted

## 1.9.1

- Routing test: **Start vendors** starts the vendors on their own, so the platform can bind to them before the test; they stay up between tests (counters start from zero each test). Each vendor shows whether the platform is bound
- A test waits up to 30 s for the platform to bind to every vendor before the clients send (before, the vendors only listened while a test ran, so a platform could not connect ahead of it)
- Vendors log a rejected bind with the system_id and address it came from (wrong system_id or password)

## 1.9.0

- **Routing test**, a new tab: up to 4 vendors and 4 clients at once, to test prefix routing.
  - Each vendor has its own port, system_id, the prefixes it should get, and its own behaviour (response delay, DLR delay, failed DLRs, TPS limit)
  - Each client is a separate customer account with its own sessions, window, TPS and a weighted prefix mix (`9053XXXXXXXX:70, 9054XXXXXXXX:30`); a saved profile can fill in its server and login
  - The client's number travels in the end-to-end marker, so each vendor counts messages per client and prefix
  - Report: client × prefix × vendor table with counts and end-to-end p95; misrouted messages with examples; lost and duplicate messages; DLRs that went to another customer than the sender; rate per client and per vendor; CSV, JSON and PDF
- Load test: recipients can be weighted (`number:weight`); without weights they take turns as before
- `tools/mini-router.js`: a small prefix router for trying the routing test without a platform, with optional misroutes, lost messages and wrong-customer DLRs

## 1.8.0

- **Window advice.** The client cannot send faster than sessions × window ÷ response time. One field test sent 9,500 TPS for a 10,000 target: 12 sessions × window 100 at 125 ms is 9,600. Now:
  - New setting *Gateway window*: the gateway account's per-session window limit (0 = unknown)
  - Under the settings, a line shows the window limit and the window needed for the target, from the last test's response p95. It warns when the window or the gateway account's window has to be raised
  - During a test, sending below the target for 3 s while every session has a full window gives an event with the needed window (target × p95 ÷ sessions + 20%). If that is above the gateway window, it says to raise the gateway account's window setting too. Also a report finding, and in the CSV
  - A start event when the client window is above the gateway window
- **Average after ramp-up**: the average TPS now leaves out the ramp-up. The average including it is still shown, in the report and in the CSV. Before, the ramp-up lowered the average (5 s of ramp-up in a 60 s test: about −4%)
- CSV: `window_full` per second
- Measured on 2 vCPU, 12 sessions, ~123 ms responses, DLRs on: 10,000 TPS with window 200 or 400 → 10,000/s; 20,000 TPS with window 400 → 19,975/s (client CPU 36%); 20,000 TPS with window 200 → 18,870/s, flagged with a needed window of 270

## 1.7.0

- **Built-in vendor under gateway load**: built to take 6,000–8,000 TPS from a gateway like a real vendor. See "Built-in vendor under load" in the README
  - submit_sm_resp no longer waits behind DLRs: responses go out first on every connection; DLRs are sent in short time slices and only while the socket is not backed up. Journal writes and compaction moved to a worker thread (before: 100–150 ms pauses, seconds with ~1M pending)
  - Retries use exponential back-off with jitter, 1 s → 30 s by default, so DLRs rejected together do not return together. MSGQFUL (0x14), THROTTLED (0x58) and other temporary errors are retried until delivered; permanent errors (0x01, 0x02, 0x03, 0x0A, 0x0B, 0x0C by default, configurable) are not retried and are counted as permanentFailed
  - Before, retries of a system_id were limited to 500/s and blocked fresh DLRs behind them, and the pending queue was capped at 1M, after which new DLRs were dropped. Now retries are not rate limited, pending DLRs are held up to 5M and nothing is dropped unless a configured limit says so (attempt limit, off by default; max age, 72 h)
  - DLR rate limit, total and per bind (off by default); the window still applies
  - DLR delay: fixed, or uniform, normal or exponential around the mean
  - Metrics: a one-line summary every 5 s in the vendor log, and `GET /metrics` / `POST /metrics/reset` on 127.0.0.1 (port = vendor port + 1000): submit_sm_resp p50/p95/p99, submit and DLR TPS, queue depth, retry waiting, rejections by code, dropped, permanentFailed, expired, CPU, heap, event-loop delay
  - New settings in the vendor panel under *Advanced DLR settings*
- Test gateway: *reject every Nth DLR* with a chosen status, to recreate a gateway that answers MSGQFUL
- `tools/vendor-load-check.js`: the acceptance run (8,000 TPS × 10 min, 10 binds, window 200), with or without 1 in 3 DLRs rejected
- Acceptance on 2 vCPU: 8,000 TPS × 10 min, 10 binds, window 200 — submit_sm_resp p99 32.5 ms at the client (1.34 ms inside the vendor), 4,779,270 of 4,779,270 DLRs, none dropped. With every third DLR rejected with MSGQFUL: p99 13.8 ms (0.83 ms), 2,388,078 rejections retried, 4,776,158 of 4,776,158 DLRs delivered, none dropped

## 1.6.0

- **DLR redelivery** in the built-in vendor, like a real SMSC. Before, a DLR the vendor could not send right away was simply lost (in one load test a gateway restart cost 7,329 DLRs). Now:
  - A DLR that cannot be delivered is kept per system_id: no RX/TRX bind for that system_id, the connection dropped before the deliver_sm_resp, an error deliver_sm_resp, or none within 30 s
  - DLRs go to any RX/TRX bind of the system_id that submitted the message, not only to the connection it came in on
  - When the system_id binds again, pending DLRs go out oldest first at a set rate (500/s by default) within the window (1,000 unconfirmed per connection); new DLRs follow in order and then flow at full speed. One log line per reconnect: "Started delivering N pending DLRs to <system_id>"
  - A DLR leaves the queue only on deliver_sm_resp status 0; errors and time-outs are retried after 1, 2, 4 … 60 s
  - A redelivered DLR is identical to the first attempt: same id in the receipt text and in `receipted_message_id` (0x001E), same stat, err, submit date and done date. The submit date is now the real submit time
  - Pending DLRs survive a vendor restart, also a hard kill: an append-only journal in the data folder (`dlr-queue-<port>.log`), compacted as it grows. Kept for 72 hours by default, then dropped and counted as expired
  - Counters: pending per system_id, redelivered, retried, expired, dropped. Settings in the vendor panel: DLR redelivery on/off (on by default), redelivery rate, retention
- Fix: the vendor did not recognise deliver_sm_resp (command id compared as a signed number); it is now used to confirm DLRs
- `tools/dlr-redelivery-check.js`: 10,000 submits, gateway away for 30 s, with and without a vendor restart or crash in between; every DLR arrives once with the right message_id
- Normal flow unchanged: 10,000 TPS with DLRs on 2 vCPU, also with the journal on

## 1.5.1

- Fix: the built-in vendor's message_ids could repeat. They were a 6-hex-digit counter that started again from `100000` whenever the vendor process restarted, so a gateway could match a DLR to the wrong submit. Ids now look like `19A31B2C4F07A3C-1F4`: the start time in ms plus 16 random bits, renewed on every start, then a counter that never wraps. About 20 characters, inside SMPP 3.4's 65-byte limit; the dash keeps gateways from converting the id between hex and decimal
- The DLR uses the same id in the receipt text (`id:`) and in the `receipted_message_id` TLV (0x001E), as before; a test now checks both against submit_sm_resp
- New vendor setting *Reuse message_id every N* (test scenario, 0 = off by default) to see how a platform copes with repeated ids
- Test: 1,000,000 submits with a vendor restart in between, plus a vendor in a second process, produce no duplicate message_id

## 1.5.0

- **Vendor messages**: a new tab lists the last 1,000 messages that reached the built-in vendor, decoded: account (system_id), sender, recipient, data_coding with its alphabet (GSM7, UCS2, Latin-1, IA5, binary; GSM 03.38 coding groups such as 0x10 / 0xF0 too), concatenated part from the UDH, text with control characters shown, and the raw short_message in hex. Search, auto refresh, CSV export, clear
- The vendor keeps the raw bytes and decodes only when the list is opened, so throughput at 10,000 TPS is unchanged

## 1.4.0 — first public release

- Interface in English and Turkish, with a language switch
- Desktop builds for macOS, Windows and Linux; Docker image on GitHub Container Registry
- Automated tests (`npm test`) for the client, load engine, analysis and translations
- Fix: step-change events could repeat in the report timeline
- Fix: Docker data folder ownership is corrected on start
- Fix: a load test no longer hangs when the platform never answers a bind; it continues with the sessions that bound

## 1.3.0

- Performance reports: latency onset, saturation point and cause, peak capacity, latency drift, acceptance criteria with pass/fail
- Step (staircase) load tests
- Report archive, report page with charts, PDF / CSV / JSON export
- Vendor processing capacity setting to simulate a slow operator

## 1.2.0

- Web server edition with password login, shared state across browsers, Docker image
- Vendor settings persist across restarts

## 1.1.0

- Load test mode: parallel binds, window, token-bucket rate control, throttle back-off, live charts
- Built-in vendor reachable from the network, end-to-end tracking (loss, duplicates, latency)

## 1.0.0

- Desktop SMPP client: bind, submit_sm (GSM-7 / Latin-1 / UCS-2, UDH / message_payload), DLR and MO, PDU log, profiles
