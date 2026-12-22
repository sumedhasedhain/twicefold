# Roadmap

Ideas, without dates:

- Publish to npm.
- Key scope: the same key sent by two users must not share a result.
- Key expiry, for servers with a short or adjustable lifetime.
- Bodies other than JSON, for webhooks with form data or signed raw text.
- Signing of the request body, so that webhook receivers which check signatures can be tested.
- Different operations in changed order, such as "cancelled" before "created".

Not planned: load generation, schema fuzzing.
