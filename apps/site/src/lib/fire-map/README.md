# Fire Map links

Link to `pageHref("map") + "#bbox=west,south,east,north"` to frame a place.
Use WGS 84 decimal longitude and latitude in that order. For example,
`/map/#bbox=72.65,15.60,80.90,22.05` frames a region in western India.
Use the place's published boundary extent and leave the existing site base
path intact.

The map adds padding, including space for phone controls and the hotspot
list. It falls back to the India view for missing or invalid bounds. An
explicit `view` query parameter takes precedence over the bounds, so links
from place pages should omit it. Other query parameters, such as
`?window=7d#bbox=…`, work with a bounds link.

The new design keeps the state with a district: `#place=<state>-<district>`.
Use `#place=<lgd>` when a page does not have local bounds. The map looks up
the exact LGD code in the publication's area index and search shards. For
older indexes, it can frame recent points assigned to that place when the
24-hour file is within the initial download budget. It opens the India view
if the place or its location cannot be resolved.

The map reads heat output and platform names from current point files.
Older snapshots still open, and Hottest uses their daily source files.
The selected hotspot loads the publication's optional `hotspot_events`
object when fire pages are enabled. That index matches public hotspot IDs
to the exact published event membership. It is fetched on selection.
