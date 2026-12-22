# Configuration

A config is one JSON file of at most 1 MiB. Unknown settings are errors, so a typo is never ignored. Only `request.url` is required.

Paths into JSON are JSON Pointers ([RFC 6901](https://www.rfc-editor.org/rfc/rfc6901)), such as `/data/id`. Where a list of paths is ignored, `*` stands for any key or index: `/items/*/updatedAt`.

## `request`

The operation under test. It must succeed with a 2xx status each time it is sent with a new key.

| Setting   | Default | Meaning                                                                               |
| --------- | ------- | ------------------------------------------------------------------------------------- |
| `url`     |         | Absolute `http` or `https` URL                                                        |
| `method`  | `POST`  | `POST`, `PUT`, `PATCH` or `DELETE`                                                    |
| `headers` | `{}`    | Extra headers. `${NAME}` is replaced by an environment variable and treated as secret |
| `body`    | none    | JSON. `{{uuid}}` in a string is replaced by a value that is new for each operation    |

`Host`, `Content-Length`, `Transfer-Encoding`, `Connection`, `Expect` and `Upgrade` cannot be set.

## `key`

| Setting   | Default           | Meaning                                                                            |
| --------- | ----------------- | ---------------------------------------------------------------------------------- |
| `in`      | `header`          | `header` or `body`                                                                 |
| `name`    | `Idempotency-Key` | The header name                                                                    |
| `format`  | `quoted`          | `quoted` sends `"8e03…"` as the draft requires; `raw` sends the key without quotes |
| `pointer` |                   | For `in: "body"`: where the key goes, such as `/idempotency_key`                   |

## `alternateBody`

A second valid body, for `different-body`. It must succeed with a key of its own; twicefold checks that first.

## `failingRequest`

`headers` and/or `body` that make the server answer with an error, for `after-error`. Headers are added to those of `request`; a body replaces it. The best choice is a fault that strikes after the key was stored and that is gone at the second attempt. If you give both a body and headers, twicefold measures the effect of that body without the headers first. With only a body, a changed state usually stays inconclusive. Good causes are a test hook in your server or a provider sandbox.

## `probe`

A GET that returns JSON showing the effect of the operation.

| Setting   | Default | Meaning                                                             |
| --------- | ------- | ------------------------------------------------------------------- |
| `url`     |         | Absolute URL. It is subject to the same host check as `request.url` |
| `headers` | `{}`    | As above. The headers of `request` are not copied                   |
| `select`  | all     | Look only at these paths                                            |
| `ignore`  | `[]`    | Leave out these paths, given from the root of the document          |
| `delayMs` | `0`     | Wait before each look, for effects that arrive after the response   |

The state should contain something countable: a list, a total or a counter. A list limited to a fixed number of rows stops counting when it is full.

## `compare`

| Setting      | Default                        | Meaning                                           |
| ------------ | ------------------------------ | ------------------------------------------------- |
| `headers`    | `["content-type", "location"]` | Response headers that must be equal in duplicates |
| `ignoreBody` | `[]`                           | Paths in the response body that may differ        |

## `expect`

| Setting          | Default      | Options                                                                                                    |
| ---------------- | ------------ | ---------------------------------------------------------------------------------------------------------- |
| `replay`         | `identical`  | `identical`: same status, compared headers and body. `success`: any 2xx, as long as the state is unchanged |
| `concurrent`     | `either`     | `conflict`: at most one duplicate may succeed at first. `replay`: no duplicate may get a conflict          |
| `differentBody`  | `either`     | `reject`: must be a 4xx. `replay`: must return the original result                                         |
| `afterError`     | `either`     | `retry`: the second attempt must succeed. `replay`: it must return the stored error                        |
| `missingKey`     | `undeclared` | `reject`: must be a 4xx. `accept`: must be allowed. Undeclared, an accepted request is inconclusive        |
| `conflictStatus` | `[409]`      | 4xx statuses that mean "the original is outstanding"                                                       |

## `concurrent`

| Setting    | Default | Meaning                                                                                                |
| ---------- | ------- | ------------------------------------------------------------------------------------------------------ |
| `requests` | `8`     | Duplicates per round, 2 to 32                                                                          |
| `rounds`   | `3`     | 1 to 20. Each round uses a new key                                                                     |
| `headers`  | `{}`    | Headers for the burst only, for example to switch on a delay or barrier in a test build of your server |

## Other settings

| Setting     | Default     | Meaning                                                                                       |
| ----------- | ----------- | --------------------------------------------------------------------------------------------- |
| `name`      | `twicefold` | Title in reports                                                                              |
| `timeoutMs` | `10000`     | Limit for each request, 50 to 120000                                                          |
| `settleMs`  | `2000`      | How long to keep retrying after a conflict, and to wait for an abandoned request, 50 to 60000 |
| `$comment`  |             | Ignored                                                                                       |
