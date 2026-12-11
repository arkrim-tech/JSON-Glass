# Third-party notices

JSON Glass is MIT licensed (see [LICENSE](./LICENSE)). It bundles the following JSON-LD
context documents so that common vocabularies validate offline. They are unmodified copies.

| File                                                                                 | Source                                             | Licence                                                                                  |
| ------------------------------------------------------------------------------------ | -------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| [`schema.org.jsonld`](./crates/json-glass-core/contexts/schema.org.jsonld)           | Schema.org release 29.0, `schemaorgcontext.jsonld` | [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/)                          |
| [`activitystreams.jsonld`](./crates/json-glass-core/contexts/activitystreams.jsonld) | W3C Activity Streams 2.0 namespace context         | [W3C Software and Document License](https://www.w3.org/copyright/software-license-2023/) |
| [`credentials-v1.jsonld`](./crates/json-glass-core/contexts/credentials-v1.jsonld)   | W3C Verifiable Credentials Data Model 1.1 context  | W3C Software and Document License                                                        |
| [`credentials-v2.jsonld`](./crates/json-glass-core/contexts/credentials-v2.jsonld)   | W3C Verifiable Credentials Data Model 2.0 context  | W3C Software and Document License                                                        |

Rust and npm dependencies keep their own licences; `cargo tree` and `npm ls` list them.
