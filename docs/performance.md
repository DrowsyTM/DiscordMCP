# Where a Discord lookup spends its time

A warm browser saves most of the startup cost. It doesn't make a fresh photo appear sooner. If a search result already answers a question, use its text. Open the result when the image or surrounding messages matter.

## Cold start versus repeat lookup

The same five calls listed servers, listed channels, read a channel, searched the server and opened one photo with `radius: 0`. These are mean elapsed times for three runs per starting state, measured in December 2026 on Windows with Node 24.24 and headless Edge 159. They describe one workload, not a latency guarantee.

| Phase | Cold | Warm |
| --- | ---: | ---: |
| Connect and list tools | 246 ms | Already connected |
| List servers and channels | 7,804 ms | 11 ms |
| Read the channel | 577 ms | 202 ms |
| Search | 891 ms | 1,025 ms |
| Open the photo | 2,260 ms | 2,275 ms |
| **Total** | **11.78 s** | **3.51 s** |

Cold runs started at SDK connection with a signed-in profile. Warm runs started at `list_servers` in the same tab, back at the bottom of the channel with the search panel open. Timing ended at the full stdio response, excluding model time, resets and shutdown. The final photo matched within one RGB level. Some intermediate image labels changed with the panel open.

## Why wait for the photo?

Discord highlights the destination of a Jump. In a separate comparison, switching between two results produced a screenshot in 449 ms that differed from the settled image by up to 55 RGB levels. Waiting for the active highlight took 2,264 ms and matched the settled image exactly. A faster reply with tinted pixels is a failed read.

Reopening the same hit is different. If the position still matches, the server can read the current text and capture fresh pixels without another Jump. It doesn't reuse the earlier screenshot.

## Comparing changes

- Measure the complete sequence an assistant needs. Returning a server list before restoring folders saved about 48 ms on the first call in five paired trials, but less than 1 ms across that call and the immediate channel listing.
- Alternate the baseline and candidate on the same starting view. Separate browser launches from warm reads. Compare message order, labels, omitted tiles and preview pixels before comparing timings.
- Use [offline tests](../README.md#local-tests) for repeatable layout and rendering cases. They cannot measure Discord's network delay. Keep any live measurements aggregate: omit queries, IDs, messages and screenshots.
