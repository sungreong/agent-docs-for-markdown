# VS Code extension memory benchmark (2026-10-31)

## Setup

- Windows, VS Code 1.143.0, 30.67 GB RAM.
- Each run used a fresh VS Code user-data directory and extension directory. The older package was `markdown-agent-docs-0.1.70.vsix`; the optimized package was built from the 0.1.71 workspace before the final 30-second graph-cache expiry change.
- RSS was read from the actual `Code.exe` extension-host processes with VS Code `--status` and Windows process information. Numbers below are MiB, rounded to one decimal place.
- The three-window test opened separate project folders and one Markdown file per window. The graph test used a copied workspace with 240 Markdown files and a 5.6 MB Source Graph database. Both packages returned 80 results for the same body search.

## Results

| Scenario | Older package | Optimized package | Observation |
| --- | ---: | ---: | --- |
| Three Markdown windows, extension-host RSS sum, final sample | 657.2 | 622.7 | 34.5 MiB lower in this sample |
| One 240-file graph, extension host after body search | 216.0 | 205.2 | 10.8 MiB lower |
| Same graph, extension host after closing graph tab | 216.1 | 200.3 | 15.8 MiB lower |
| Two-window VS Code process RSS sum after closing graph tab | 2078.8 | 2063.2 | 15.6 MiB lower |

The three-window result varied during stabilization: the optimized process sum was about 661 MiB in two earlier samples, then 622.7 MiB. The older package was stable near 657 MiB. VS Code and other built-in processes dominate total RSS, so these single-run differences should not be treated as a guaranteed percentage reduction for every multi-project session. Package versions also differ by more than memory changes.

For comparison, an isolated Node benchmark on the original 24 MB graph database measured 109 MiB idle RSS after three searches with `sql.js` loaded in the parent process and 40 MiB when each search ran in a short-lived child. This isolates the search implementation; it is not a whole-VS-Code measurement.

## Changes supported by the measurements

- Markdown no longer triggers extension activation on every window. The older package's extension-host logs showed `onLanguage:markdown` activation in all three windows; the optimized package did not activate on Markdown open.
- Source Graph SQLite read and search run in a short-lived child, so the extension host does not retain the SQL.js runtime after search.
- Graph, Audit, and Template Builder webviews release their hidden renderer context and restore compact UI state when reopened.
- Graph DB cache is cleared when the graph panel hides or closes. After this benchmark, it was additionally bounded to 30 seconds while the panel remains visible. That final expiry change passed build and guard tests, but was not included in the VS Code process measurements above.
- After this benchmark, Source Graph file watchers were moved to the visible Graph panel, and hidden-panel searches were changed to run an on-demand incremental index check. These changes remove the two Source Graph watchers and automatic save-triggered graph work from idle windows. Their additional RSS effect has not been measured in VS Code yet.

## Reproduction notes

Use the same VS Code executable, clean user-data directories, project files, and search query for both packages. Confirm the extension-host PID and activation event in `--status` and `exthost.log`. Record several RSS samples after startup and after graph close; separate extension-host RSS from the sum of all Code processes. Avoid extrapolating the isolated Node percentage to total VS Code RAM.

## On-demand and idle-release measurements (2026-10-31)

The follow-up benchmark copied 240 Markdown files from the earlier graph fixture into a temporary workspace and built a 5.4 MiB DB. Each CLI scenario ran five times. The table reports medians including Node process startup. Peak RSS was sampled inside each child process every 5 ms; it is transient child RSS, not VS Code's idle RAM. These are workflow comparisons using the same current CLI implementation, not an A/B test of two VSIX builds.

| Workflow | Before on-demand change | After on-demand change | Effect |
| --- | ---: | ---: | --- |
| Hidden Graph, one Markdown save | `update-file` 497 ms, 110.7 MiB peak child RSS | No Graph process or watchers | Background indexing work removed until Graph use |
| Search with unchanged DB | Query 376 ms, 66.3 MiB peak child RSS | One freshness-checking search 470 ms, 74.1 MiB peak child RSS | Search takes 94 ms longer in this fixture |
| Search after an edited file, including indexing | Update 497 ms + query 376 ms | One freshness-checking search 470 ms, 93.9 MiB peak child RSS | 873 ms vs 470 ms of CLI work; old update normally ran in the background after a 600 ms debounce |
| Open Graph with stale DB, refresh step only | Full update 914 ms, 132.1 MiB peak child RSS | Incremental sync 426 ms, 73.5 MiB peak child RSS | Refresh step 488 ms faster and 58.6 MiB lower peak child RSS when no files changed |
| Read cached Graph DB | 357 ms, 70.2 MiB peak child RSS | Same read path | First visible graph remains available before background freshness check |

An isolated Chromium run used the real Graph HTML for the same 240-file DB, with three active-to-paused samples. Active renderer RSS median was 209.5 MiB; lightweight paused HTML was 205.2 MiB, a 4.3 MiB reduction. Renderer JavaScript heap fell from 2.6 to 1.4 MiB. Closing the only Graph page removed the renderer process in that isolated browser (one renderer to zero; close took 20 ms). This is why idle `close` is the default after five minutes; `pause` is available for users who prefer a persistent tab. The browser graph rendered in a median 93 ms after navigation. Real VS Code may share renderer processes, so these browser RSS values do not establish a per-window VS Code RAM saving.

Isolated VS Code extension tests with the same 240-file workspace set the idle interval to six seconds. The Graph tab count went from 1 to 0 after inactivity and back to 1 on reopen. The Source Graph module was absent from `require.cache` after a File Browser refresh and loaded only when Graph opened. Extension-host RSS before/after opening Graph was 207.7/215.3 MiB and 221.4/230.1 MiB in two separate profiles; these differences include DB read, renderer messages, and unrelated host work, so they are not a pure module-size measurement. In one run the first Graph command took 909 ms and reopening after idle took 477 ms; these timings include DB read and cold module loading, and do not isolate either cost. In two runs, total isolated Code-process RSS changed from 1898.1 to 1877.9 MiB and from 1929.2 to 1896.6 MiB after idle close. Extension-host RSS changed by +1.5 and -2.2 MiB respectively, and renderer process count stayed at 2 in both. These observations do not establish a repeatable RAM saving: VS Code reused renderer processes and RSS changed with unrelated activity.

### Full five-minute idle check

A separate clean VS Code profile used the default five-minute idle timer and the same 240-file workspace. The Graph stayed open for 30 seconds before the first sample, then was left untouched. The test sampled after the five-minute close, waited another two minutes, and reopened the Graph. RSS is the sum of Windows `WorkingSetSize` for Code processes belonging to that profile; extension-host RSS is measured inside the extension host. No other project windows were included.

| Stage | Graph tabs | Code processes | Renderer processes | Total Code RSS | Renderer RSS sum | Extension-host RSS |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Graph open, 30 seconds settled | 1 | 10 | 2 | 1537.8 MiB | 423.4 MiB | 185.2 MiB |
| After five-minute idle close | 0 | 9 | 1 | 1337.8 MiB | 286.0 MiB | 181.7 MiB |
| Two more minutes idle | 0 | 9 | 1 | 1324.5 MiB | 272.2 MiB | 182.0 MiB |
| Graph reopened | 1 | 10 | 2 | 1509.1 MiB | 417.6 MiB | 187.9 MiB |

The open-to-idle total RSS difference was 200.0 MiB and grew to 213.3 MiB after two more minutes. The renderer count fell by one and returned on reopen, which supports the idle Graph panel as a material part of the difference. Normal RSS drift also occurred before the close: adjacent external samples were 1460.3 MiB with two renderers just before the timeout and 1338.2 MiB with one renderer shortly after, a 122.1 MiB drop across that interval. This is one machine and one workspace, so neither 122 MiB nor 200 MiB is a guaranteed saving per window. The first Graph command took 613 ms and reopen took 429 ms in this run.

The new behavior removes two Source Graph file watchers per activated window while Graph is hidden, limits active Graph watchers to the selected workspace folder, and stops File Browser watchers while its view is hidden. File Browser index caches are cleared after five hidden minutes. Unchanged searches take about 94 ms longer in the CLI fixture to check freshness; opening the Graph after a stale index avoids a full rebuild if files are unchanged. A controlled multi-window VS Code A/B RSS comparison for these latest changes has not been run.

The design follows the official [VS Code Extension Host guide](https://code.visualstudio.com/api/advanced-topics/extension-host) on lazy activation, [Webview guide](https://code.visualstudio.com/api/extension-guides/webview) on discarding hidden content and using compact state, and [VS Code API file-watcher guidance](https://code.visualstudio.com/api/references/vscode-api) on minimizing recursive watchers and scoping them to the relevant workspace folder.

Reproduce the CLI numbers with `node tools/benchmark-source-graph-demand.mjs <240-file-fixture>` from `vscode-extension`. Reproduce the isolated browser numbers with `node tools/benchmark-source-graph-webview.mjs <source-graph.sqlite>` after setting `MPS_PLAYWRIGHT_MODULE_ROOT` and `MPS_CHROME_PATH`. The VS Code idle test runner is `tools/vscode-idle-integration` and was launched with `--extensionDevelopmentPath` and `--extensionTestsPath` in a clean user-data directory.

### Two simultaneous VS Code windows and a kept-open control

Two isolated Extension Development Host windows ran concurrently with the default five-minute `close` action. Window A used 240 Markdown files and a 5.4 MiB graph DB; window B used one Markdown file. Both had separate VS Code user-data and extension directories. A third isolated run used the **same one-file project as B**, set `sourceGraphIdleMinutes` to `0`, and kept its Graph tab open for the full observation period. Values are Windows `WorkingSetSize` summed across Code processes belonging to each profile, not memory attributable solely to this extension. Each row is one run, not a statistical average.

| Window and condition | Graph open (~30 s) | After ~5 min | After 2 more min | Renderer count at ~5 min |
| --- | ---: | ---: | ---: | ---: |
| B, one file, automatic Graph close | 1539.5 MiB | 1361.1 MiB (−178.4) | 1322.6 MiB (−216.9) | 2 → 1 |
| Control, same one file, Graph kept open (`idleMinutes=0`) | 1547.0 MiB | 1481.7 MiB (−65.3) | 1473.9 MiB (−73.1) | 2 → 2 |

B's Graph tab count was 1 → 0 → 1 on open, idle close, and reopen. The extension-host RSS was 185.6 → 179.1 → 180.7 MiB. Reopening took 534 ms in this run. In the control, the tab count stayed 1 → 1 → 1; extension-host RSS was 192.2 → 187.6 → 187.8 MiB. **RAM can decrease with the Graph still open**: the control lost 65.3 MiB over five minutes, likely from normal VS Code/Windows working-set changes. Its Graph renderer remained resident, however. B lost 113.1 MiB more than the control's five-minute drift, but separate runs and ordinary process variation mean that difference is an observation, not a guaranteed saving. An adjacent external sample for B, immediately around the close, was 1477.8 → 1363.3 MiB (−114.5 MiB), with renderer count 2 → 1.

Window A's first attempt stalled during Graph DB read, so it does not provide a valid fully rendered Graph baseline. A fresh 240-file fixture and clean profile completed the first open while the kept-open control was running. External samples for that retry were 1812.0 MiB at 20:30:14, 1766.2 MiB at 20:34:24 with two renderers just before idle close, and 1637.2 MiB at 20:35:01 with one renderer after close. The adjacent drop was **129.0 MiB**. A read child process stalled when the retry reopened the Graph, so no reliable post-reopen command duration or final runner result is available for this retry. The earlier completed single-window 240-file run above did reopen in 429 ms. This intermittent read stall needs separate investigation before making a reliability claim for 240-file reopen.

To reproduce the kept-open control, launch `tools/vscode-idle-integration` in a clean VS Code profile with `MPS_IDLE_TEST_MINUTES=0`, `MPS_IDLE_TEST_EXPECT_CLOSE=0`, `MPS_IDLE_TEST_OBSERVE_MS=302000`, `MPS_IDLE_TEST_OPEN_WAIT_MS=30000`, and `MPS_IDLE_TEST_POST_WAIT_MS=120000`. The runner checks that the Graph tab remains open and records process counts and RSS at each stage.

### Switching between Graph and code while keeping the Graph tab

A separate VS Code integration run disabled the five-minute timer (`sourceGraphIdleMinutes=0`), opened Graph, then opened `README.md` in the **same editor group**. It waited 15 seconds at each stage. The Graph tab stayed in the group, became inactive for code work, and became active again after selecting the first tab. RSS again sums all Code processes in each isolated profile.

| Run | Graph active | Code tab active, Graph hidden | Graph tab selected again |
| --- | ---: | ---: | ---: |
| Before the late-read guard | 1676.6 MiB, 2 renderers | 1500.9 MiB, 1 renderer (−175.7 MiB) | 1590.5 MiB, 2 renderers |
| After the late-read guard | 1656.8 MiB, 2 renderers | 1483.9 MiB, 1 renderer (−172.9 MiB) | 1566.1 MiB, 2 renderers |
| Final change, 10-second samples | 1874.6 MiB, 2 renderers | 1657.9 MiB, 2 renderers (−216.7 MiB) | 1605.6 MiB, 2 renderers |
| Final change, 30-second samples | 1509.4 MiB, 2 renderers | 1463.8 MiB, 1 renderer (−45.6 MiB) | 1573.8 MiB, 2 renderers |

The before/after process RSS differences are run-to-run variation; the guard is **not** a measured 172.9 MiB optimization. VS Code already discards the hidden Graph webview context because `retainContextWhenHidden` is false. Its renderer process may linger: the 10-second final sample still had two renderers, while the 30-second sample had one. In the latter run, renderer RSS sum fell from 433.7 to 343.0 MiB (−90.7 MiB); other VS Code processes changed at the same time, so total Code RSS fell only 45.6 MiB. The change increments the render generation when the panel hides or closes, cancels in-flight visible Graph DB reads, and prevents a read that finishes afterward from rendering into the hidden/disposed panel. It also resumes an idle-paused Graph when its tab is selected again. This protects rapid tab switching from restoring stale Graph work or leaving its query child running. A further integration run switched to code as soon as the Graph tab appeared, before the first read finished: the Graph remained as an inactive tab with one renderer and no `source-graph-query.mjs read` child left, then selecting that tab restored the second renderer. The normal integration runs confirm that selecting the Graph tab again, without invoking the Open Graph command, restores its renderer. These runs do not measure the webview's exact time to interactive or prove that every DB read completes; the earlier 240-file reopen stall remains a separate issue.
