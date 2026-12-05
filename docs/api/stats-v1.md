# Statistics API v1

The statistics API gives counts of views, unique views and likes for each calendar bucket.

- It is public. Authentication is not necessary, and a browser on any origin can call it.
- It gives totals only. It does not tell you who viewed or liked a screenshot.
- It is independent of REST v1.

## Request

```
GET https://halloffame.cs2.mtq.io/api/stats/v1/series
```

| Parameter     | Value                                         | If you do not give it    |
| ------------- | --------------------------------------------- | ------------------------ |
| `metrics`     | A list of `views`, `uniqueViews`, `favorites` | All three metrics        |
| `creator`     | A creator ID                                  | Give `screenshots`       |
| `screenshots` | A list of 1 to 250 screenshot IDs             | Give `creator`           |
| `split`       | `screenshot` or `city`                        | One series for the scope |
| `bucket`      | `day`, `week`, `month` or `year`              | Error: it is mandatory   |
| `timezone`    | An IANA timezone name                         | `UTC`                    |
| `from`        | A date, `YYYY-MM-DD`                          | The first event          |
| `to`          | A date, `YYYY-MM-DD`                          | Now                      |

- Give `creator` or `screenshots`, not the two together.
- Put commas between the items of a list.
- Give each parameter one time only.
- An item that you repeat in a list counts one time.

Example: the three metrics of a creator for each month, with one series for each city, in Paris time.

```
GET /api/stats/v1/series?creator=65a1f0c2e4b0a1b2c3d4e5f6&split=city&bucket=month&timezone=Europe/Paris
```

## Metrics

| Metric        | What it counts                                                                   |
| ------------- | -------------------------------------------------------------------------------- |
| `views`       | Each view of a screenshot, in the bucket of the view.                            |
| `uniqueViews` | The first view of a screenshot by each viewer, in the bucket of that first view. |
| `favorites`   | Each like of a screenshot, in the bucket of the like.                            |

- You can add the counts of different screenshots or of different buckets. The sums are exact.
- Thus the series of a city is the sum of the series of its screenshots, and a year is the sum of its months.
- A viewer who sees two screenshots counts as two unique views.
- A range does not change the count of a bucket.
- The counts use the data that exists at the time of the query. If the server deletes or merges a screenshot or a creator, the counts of old buckets change.

## Scope

The scope is the set of screenshots that the query counts.

| Parameter     | Scope                                                             |
| ------------- | ----------------------------------------------------------------- |
| `creator`     | All the screenshots of one creator. Give the ID, not the name.    |
| `screenshots` | The screenshots in the list. They can be from different creators. |

For `screenshots`:

- The limit is 250 IDs. A repeated ID counts for the limit.
- If an ID has no screenshot (for example, a deleted screenshot), the server ignores it and puts it in `skipped`.
- Screenshot IDs are not case-sensitive. The response gives them in lowercase.

## Split

| `split`      | Series                  | Label of each series   | Order of the series        |
| ------------ | ----------------------- | ---------------------- | -------------------------- |
| Not given    | One for the scope       | None                   |                            |
| `screenshot` | One for each screenshot | `"screenshot": "<ID>"` | Upload date, oldest first  |
| `city`       | One for each city       | `"city": { ... }`      | First upload, oldest first |

- A screenshot or a city with no event has a series too. Its counts are zeros.
- If two screenshots have the same upload date, the order is by ID.

### Cities

This rule is temporary, because the server has no City model at this time.

- A city is the set of screenshots of one creator that have the same city name.
- The comparison of names is exact and case-sensitive.
- A City model will replace this rule. Then the screenshots of a city can change, but the response shape will not change.

The label of a city has three fields:

| Field         | Content                                                             |
| ------------- | ------------------------------------------------------------------- |
| `name`        | The name of the city.                                               |
| `creator`     | The ID of the creator.                                              |
| `screenshots` | The IDs of the screenshots that the series counts, in upload order. |

- With a `screenshots` scope, the label gives only the screenshots of the city that are in your list.
- Two creators can have a city with the same name. These are two cities.

## Buckets

A bucket is a calendar day, week, month or year in the timezone of the query.

- A week starts on Monday.
- The name of a bucket is the local date of its first day, `YYYY-MM-DD`.
- Do not read the name as a UTC time.
- A day with a daylight-saving change is one bucket.

### Timezone

- Give an IANA name, for example `Europe/Paris`.
- You can give an alias, for example `Asia/Calcutta`.
- Use the correct letter case: `europe/paris` is an error.
- Do not give an offset: `+02:00` is an error.
- The response gives back the name that you sent.

## Range

- The first event of the scope is the earliest event of the metrics in the query.
- `from` is the first day in the range. `to` is the first day after the range.
- The two dates are in the timezone of the query. You can give only one of them.
- The server makes the range larger to get full buckets. With `bucket=week`, `from=2026-11-03&to=2026-11-10` gives the weeks `2026-11-02` and `2026-11-09`.
- The server then stops the range at the first event and at the current time. Thus the dates in the query cannot make the response larger than the data.
- If no bucket remains, or if `from` and `to` are equal, the response is empty (see "Empty response").

## Response

All queries get the same shape. This is the response to the example above, for a creator with two cities:

```json
{
  "asOf": "2026-12-05T10:31:07.000Z",
  "timezone": "Europe/Paris",
  "bucket": "month",
  "buckets": ["2026-10-01", "2026-11-01", "2026-12-01"],
  "series": [
    {
      "city": {
        "name": "Port Azure",
        "creator": "65a1f0c2e4b0a1b2c3d4e5f6",
        "screenshots": ["65a1f2d9e4b0a1b2c3d4e601", "65b7c41ae4b0a1b2c3d4e7a3"]
      },
      "views": [412, 388, 51],
      "uniqueViews": [301, 290, 44],
      "favorites": [35, 31, 4]
    },
    {
      "city": {
        "name": "Greywater",
        "creator": "65a1f0c2e4b0a1b2c3d4e5f6",
        "screenshots": ["65c90be3e4b0a1b2c3d4e9d0"]
      },
      "views": [0, 120, 37],
      "uniqueViews": [0, 97, 30],
      "favorites": [0, 12, 2]
    }
  ],
  "skipped": []
}
```

| Field      | Content                                                                         |
| ---------- | ------------------------------------------------------------------------------- |
| `asOf`     | The instant of the calculation, in UTC. It is the only instant in the response. |
| `timezone` | The timezone of the query.                                                      |
| `bucket`   | The bucket unit of the query.                                                   |
| `buckets`  | The names of all the buckets, in sequence, with no gaps.                        |
| `series`   | One entry for each series: its label, then one array of counts for each metric. |
| `skipped`  | The IDs of the `screenshots` list that have no screenshot.                      |

- All the series use the same `buckets` list.
- Each array has one count for each bucket: the count at index `i` is for `buckets[i]`.
- The arrays include the zeros, also at the start.
- The last bucket is the current bucket, which is not complete, unless `to` stops the series before it.
- An entry has only the metrics of the query, always in this order: `views`, `uniqueViews`, `favorites`.

### Empty response

A scope with no event is not an error. The status is 200, and `buckets` and the arrays are empty:

```json
{
  "asOf": "2026-12-05T10:31:07.000Z",
  "timezone": "UTC",
  "bucket": "day",
  "buckets": [],
  "series": [{ "views": [], "uniqueViews": [], "favorites": [] }],
  "skipped": []
}
```

- With no split, `series` has one entry.
- With a split, `series` has one entry for each screenshot or city of the scope.
- With a split and no screenshot in the scope, `series` is empty.

## Age of the data

- A response can be a few minutes old, because browsers and proxies keep it in their cache. The `Cache-Control` header gives the time.
- Use `asOf` to know when to get the data again.
- The counters of REST v1 (`viewsCount`, `uniqueViewsCount`, `favoritesCount`) can be different from the sum of a series. Do not compare them.

## Size

- A response is small, unless you use a split with `bucket=day`.
- For the largest creator, `split=screenshot` with `bucket=day` gives 1.3 MB of JSON, or 86 kB with gzip.
- Get this response with compression. A browser asks for compression automatically.
- To make it smaller, use a larger bucket or a range.

## Errors

The error bodies are the same as in REST v1. An error response has no `Cache-Control` header.

| Status | Cause                                  | `error` field             |
| ------ | -------------------------------------- | ------------------------- |
| 400    | The query is not valid.                | None: see `validation`    |
| 404    | The creator ID is unknown.             | `NotFoundByIdError`       |
| 503    | The query used too much database time. | `TimeBudgetExceededError` |
| 503    | The server is in maintenance.          | `MaintenanceModeError`    |

### 400

The server refuses all that it does not know:

- An unknown parameter, or a parameter given two times.
- An unknown metric, split or bucket unit, or no `bucket`.
- No scope, or the two scopes together.
- An ID with an incorrect format, an empty list, or a list above the limit.
- An unknown timezone, a timezone in the incorrect letter case, or an offset.
- A date with an incorrect format, a date that does not exist (`2026-02-29`), or `from` after `to`.

The body gives all the errors at the same time, with the values that each parameter accepts:

```json
{
  "statusCode": 400,
  "message": "Invalid query",
  "validation": {
    "errors": [],
    "properties": {
      "metrics": {
        "errors": ["Unknown metric \"likes\", expected any of: views, uniqueViews, favorites."]
      },
      "bucket": {
        "errors": ["Expected one of: day, week, month, year."]
      }
    }
  }
}
```

- The errors of a parameter are in `validation.properties.<parameter>.errors`.
- `validation.errors` has the errors that are not for one parameter: an unknown parameter, and an incorrect scope.
- The text of a message can change. Do not use it in your code.

### 404

```json
{
  "statusCode": 404,
  "message": "Could not find resource with ID \"65a1f0c2e4b0a1b2c3d4e5f6\".",
  "error": "NotFoundByIdError"
}
```

### 503

The server gives each query a limited quantity of database time. It stops a query that uses more:

```json
{
  "statusCode": 503,
  "message": "This query took longer than the server allows. Ask for fewer metrics or fewer screenshots.",
  "error": "TimeBudgetExceededError"
}
```

- The time limit is not a part of the contract. It can change in v1.
- To stay below the time limit, ask for fewer metrics or fewer screenshots.
- A larger bucket or a range makes the response smaller, but it does not decrease the database time much.

## Compatibility

A change that breaks clients gets a new version prefix. These additions do not, and they can come in v1:

- A new metric.
- A new `split` word.
- A new field in the response.
- A new type of label on a series.

Your client must ignore the fields and the labels that it does not know.
