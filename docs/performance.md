# Where a Discord lookup spends its time

In the [five-call lookup](#cold-start-versus-repeat-lookup), the mean time fell from 11.78 s with a fresh browser and a signed-in profile to 3.51 s with the channel already open. Opening the photo still took about 2.3 s either way.

If the search result already answers your question, use its text. Open the result when you need the image or surrounding messages.

## Individual tool calls

The [tool table](../README.md#tools) reports rounded medians from five cycles on December 19, 2026. Each cycle used the same signed-in tab with all server folders open on Windows, Node 24.24 and Edge 159. The clock ran from the SDK request until the client received the complete response over stdio. These measurements predate the switch to Patchright and the 1920×1080 default.

The starting view matters. Listing channels on the selected server didn't require switching servers. The scroll moved the pane rather than stopping at the bottom. Widening a photo result captured it again without another Jump. These are separate calls, not estimates of how long an assistant takes to answer.

## Cold start versus repeat lookup

In a separate comparison, each cold and warm run used five calls: list servers, list channels, read a channel, search the server and open one photo with `radius: 0`.

For this workload, the table shows mean times from three runs per starting state in December 2026 on Windows with Node 24.24 and headless Edge 159.

Cold runs started at SDK connection with a signed-in profile. Warm runs started at `list_servers` in the same tab, back at the bottom of the channel with the search panel open. Timing ended at the full stdio response, excluding model time, resets and shutdown.

| Phase | Cold | Warm |
| --- | ---: | ---: |
| Connect and list tools | 246 ms | Already connected |
| List servers and channels | 7,804 ms | 11 ms |
| Read the channel | 577 ms | 202 ms |
| Search | 891 ms | 1,025 ms |
| Open the photo | 2,260 ms | 2,275 ms |
| **Total** | **11.78 s** | **3.51 s** |

The final photo matched within one RGB level. Some intermediate image labels changed with the panel open.

## Why wait for the photo?

Discord briefly highlights the message you jump to. When we switched between two results, the screenshot taken after 449 ms still showed the tint. Its pixels differed from the settled image by up to 55 RGB levels. Waiting for the highlight to fade brought the total time to 2,264 ms, but the screenshot matched the settled image exactly.

Reopening the same hit is different. If the position still matches, the server can read the current text and capture fresh pixels without another Jump. It doesn't reuse the earlier screenshot.

## Comparing changes

- Measure the complete sequence an assistant needs. Returning a server list before restoring folders saved about 48 ms on the first call in five paired trials, but less than 1 ms across that call and the immediate channel listing.
- Alternate the baseline and candidate on the same starting view. Separate browser launches from warm reads. Compare message order, labels, omitted tiles and preview pixels before comparing timings.
- Use [offline tests](../README.md#local-tests) for repeatable layout and rendering cases. They cannot measure Discord's network delay. Keep any live measurements aggregate: omit queries, IDs, messages and screenshots.
