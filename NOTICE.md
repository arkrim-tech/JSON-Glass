# Third-party notices

JSON Glass is MIT licensed (see [LICENSE](./LICENSE)).

## Bundled JSON-LD contexts

These context documents are bundled so that the vocabularies they define validate offline. They
are unmodified copies, in [`crates/json-glass-core/contexts`](./crates/json-glass-core/contexts).

| File                 | Source                                                                 | Licence                                                                                  |
| -------------------- | ---------------------------------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `schema.org.jsonld`  | Schema.org release 29.0, `schemaorgcontext.jsonld`                     | [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/)                          |
| `security-v1.jsonld` | W3C Credentials Community Group, `https://w3id.org/security/v1`        | [W3C Software and Document License](https://www.w3.org/copyright/software-license-2023/) |
| `security-v2.jsonld` | W3C Credentials Community Group, `https://w3id.org/security/v2`        | [W3C Software and Document License](https://www.w3.org/copyright/software-license-2023/) |
| `oapr-v1.jsonld`     | Authentic Memory, `https://authenticmemory.org/ns/oapr/v1/oapr.jsonld` | [Apache License 2.0](./LICENSES/Apache-2.0.txt)                                          |

## Vocabulary term lists

[`crates/json-glass-core/vocabularies/terms.json`](./crates/json-glass-core/vocabularies/terms.json)
lists the term names (local names only) that each vocabulary defines, extracted by
[`scripts/vocabularies.mjs`](./scripts/vocabularies.mjs) from the published RDF named in the file, plus the terms the bundled security and schema.org
contexts map into those vocabularies. The XML Schema datatype names come from the
specification.

| Vocabulary                                                                                                                 | Publisher                        | Licence                                                                                  |
| -------------------------------------------------------------------------------------------------------------------------- | -------------------------------- | ---------------------------------------------------------------------------------------- |
| PROV-O, RDF, RDF Schema, SKOS, XML Schema datatypes                                                                        | W3C                              | [W3C Software and Document License](https://www.w3.org/copyright/software-license-2023/) |
| Security Vocabulary                                                                                                        | W3C                              | [W3C Software and Document License](https://www.w3.org/copyright/software-license-2023/) |
| DCMI Metadata Terms, DCMI Type Vocabulary                                                                                  | Dublin Core Metadata Initiative  | [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)                                |
| FOAF                                                                                                                       | Dan Brickley and Libby Miller    | [CC BY 1.0](https://creativecommons.org/licenses/by/1.0/)                                |
| Schema.org                                                                                                                 | Schema.org                       | [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/)                          |
| PREMIS 3 ontology; PREMIS event type, event outcome, event related agent role and cryptographic hash function vocabularies | Library of Congress (id.loc.gov) | United States government work                                                            |

Rust and npm dependencies keep their own licences; `cargo tree` and `npm ls` list them.
