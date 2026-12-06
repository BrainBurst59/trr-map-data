# Map data jobs

These are the jobs that fetch the figures shown on the Sleuthr map. Every figure on the map comes from one of
these timed jobs and nowhere else: a reader's visit never fetches anything from an outside source.

Each job reads one public source (the FBI's Crime Data Explorer, the World Bank, the Census Bureau, and the open
data portals of Seattle, Boston, Dallas, Montréal, San Francisco, Los Angeles, San Diego and Portland), drops
everything the map does not show (names, addresses, times, coordinates, the source's record numbers), converts what
is left through a mapping table kept in `mappings/`, and loads it into the map's database. Anyone can read the code
here to check how a figure is made.

**The logs of these jobs are public.** A job prints only how many figures changed, by kind and group: never a
place with a number, and nothing about a sensitive offence.

## The schedule

`.github/workflows/map-refresh.yml` runs each job on a timer. A person can also run one from the **Actions** tab:
**map-refresh, Run workflow**, then choose the job.

The city limits job (`census-places`) has no timer: it is run by hand after the Census Bureau publishes a new
year's boundary files. It loads each city's outline key, its county and the police department matched to it (a
pointer, never a figure); the matches it cannot make by name are kept by hand in `mappings/agency-places.json`.

## Running one job on your own computer

Needs Node 22 or newer.

```
npm ci --omit=dev --ignore-scripts
node run.mjs world-bank --dir ./data
```

`--dir` is the folder where a job keeps what it fetched untouched, what it last loaded, and the result of each
run. The job names are in `run.mjs`. A job loads into the database named by `SUPABASE_URL` and
`SUPABASE_SERVICE_ROLE_KEY`, so run one only against a database you mean to change.

## Where the keys go

Never in a file. They are this repository's **Settings, Secrets and variables, Actions** secrets, by these names:

- `SUPABASE_URL`
- `SUPABASE_SERVICE_ROLE_KEY`
- `FBI_API_KEY` (the FBI jobs and the city limits job)
- `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY`, `R2_BUCKET` (the private bucket that keeps the
  untouched copies; set all four or none: with none, the copies go to the `--dir` folder and are discarded
  with the runner)
