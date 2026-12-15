// Regenerates crates/json-glass-core/vocabularies/terms.json: the term lists JSON Glass uses
// to warn about IRIs that a well-known vocabulary does not define (for example a misspelt
// `prov:wasGeneratedby`).
//
// A term counts as defined when its IRI is the subject of at least one triple in the
// vocabulary's published RDF. Each source is downloaded once, parsed with n3 (Turtle and
// N-Triples) or rdfxml-streaming-parser (RDF/XML), and reduced to sorted local names.
//
// Development tooling only: the app itself never runs this. Run it when a vocabulary
// publishes a new version, then review the diff and update NOTICE.md if a source changed.
//
// Usage: npm run vocabularies

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { Parser } from 'n3';
import { RdfXmlParser } from 'rdfxml-streaming-parser';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const OUTPUT = join(ROOT, 'crates/json-glass-core/vocabularies/terms.json');
const CONTEXTS = join(ROOT, 'crates/json-glass-core/contexts');
const LOC = 'http://id.loc.gov/vocabulary/preservation';
const TIMEOUT_MS = 60_000;

/**
 * The built-in datatypes of XML Schema 1.1 Part 2, section 3. XSD publishes no RDF, so the
 * list is taken from the specification.
 */
const XSD_DATATYPES = [
  'anyType', 'anySimpleType', 'anyAtomicType', 'string', 'boolean', 'decimal', 'float', 'double',
  'duration', 'dateTime', 'time', 'date', 'gYearMonth', 'gYear', 'gMonthDay', 'gDay', 'gMonth',
  'hexBinary', 'base64Binary', 'anyURI', 'QName', 'NOTATION', 'normalizedString', 'token',
  'language', 'NMTOKEN', 'NMTOKENS', 'Name', 'NCName', 'ID', 'IDREF', 'IDREFS', 'ENTITY',
  'ENTITIES', 'integer', 'nonPositiveInteger', 'negativeInteger', 'long', 'int', 'short', 'byte',
  'nonNegativeInteger', 'unsignedLong', 'unsignedInt', 'unsignedShort', 'unsignedByte',
  'positiveInteger', 'yearMonthDuration', 'dayTimeDuration', 'dateTimeStamp',
]; // prettier-ignore

/**
 * The vocabularies to list. `namespaces` are the IRI prefixes a term is checked under; the
 * first one is the namespace the source uses. `contexts` names bundled context files whose
 * term definitions add to the list, so a document using a bundled context is never warned
 * about a term that context defines: the legacy security contexts map terms (such as
 * `sec:owner`) that the current vocabulary no longer defines, and the schema.org context
 * maps a few (such as `variablesMeasured`) that schema.org has dropped. Licences are recorded in NOTICE.md.
 *
 * Not listed: EBUCore (CC BY-NC-SA 3.0, which needs a licensing decision before its terms
 * ship in an MIT app) and OAPR (no published term list yet).
 */
const VOCABULARIES = [
  { name: 'PROV-O', namespaces: ['http://www.w3.org/ns/prov#'], source: 'https://www.w3.org/ns/prov.ttl', format: 'text/turtle' },
  { name: 'PREMIS 3', namespaces: ['http://www.loc.gov/premis/rdf/v3/'], source: 'https://id.loc.gov/ontologies/premis-3-0-0.nt', format: 'application/n-triples' },
  { name: 'DCMI Metadata Terms', namespaces: ['http://purl.org/dc/terms/'], source: 'https://www.dublincore.org/specifications/dublin-core/dcmi-terms/dublin_core_terms.ttl', format: 'text/turtle' },
  { name: 'DCMI Type Vocabulary', namespaces: ['http://purl.org/dc/dcmitype/'], source: 'https://www.dublincore.org/specifications/dublin-core/dcmi-terms/dublin_core_type.ttl', format: 'text/turtle' },
  { name: 'Security Vocabulary', namespaces: ['https://w3id.org/security#'], source: 'https://www.w3.org/2025/credentials/vcdi/vocab/v2/vocabulary.ttl', format: 'text/turtle', contexts: ['security-v1.jsonld', 'security-v2.jsonld'] },
  { name: 'FOAF', namespaces: ['http://xmlns.com/foaf/0.1/'], source: 'https://xmlns.com/foaf/spec/index.rdf', format: 'application/rdf+xml' },
  { name: 'Schema.org', namespaces: ['https://schema.org/', 'http://schema.org/'], source: 'https://schema.org/version/latest/schemaorg-current-https.ttl', format: 'text/turtle', contexts: ['schema.org.jsonld'] },
  { name: 'RDF', namespaces: ['http://www.w3.org/1999/02/22-rdf-syntax-ns#'], source: 'https://www.w3.org/1999/02/22-rdf-syntax-ns.ttl', format: 'text/turtle' },
  { name: 'RDF Schema', namespaces: ['http://www.w3.org/2000/01/rdf-schema#'], source: 'https://www.w3.org/2000/01/rdf-schema.ttl', format: 'text/turtle' },
  { name: 'XML Schema datatypes', namespaces: ['http://www.w3.org/2001/XMLSchema#'], source: 'https://www.w3.org/TR/xmlschema11-2/#built-in-datatypes', terms: XSD_DATATYPES },
  { name: 'SKOS', namespaces: ['http://www.w3.org/2004/02/skos/core#'], source: 'https://www.w3.org/2009/08/skos-reference/skos.rdf', format: 'application/rdf+xml' },
  { name: 'PREMIS Event Type', namespaces: [`${LOC}/eventType/`], source: 'https://id.loc.gov/vocabulary/preservation/eventType.nt', format: 'application/n-triples' },
  { name: 'Cryptographic Hash Functions', namespaces: [`${LOC}/cryptographicHashFunctions/`], source: 'https://id.loc.gov/vocabulary/preservation/cryptographicHashFunctions.nt', format: 'application/n-triples' },
  { name: 'PREMIS Event Outcome', namespaces: [`${LOC}/eventOutcome/`], source: 'https://id.loc.gov/vocabulary/preservation/eventOutcome.nt', format: 'application/n-triples' },
  { name: 'PREMIS Event Related Agent Role', namespaces: [`${LOC}/eventRelatedAgentRole/`], source: 'https://id.loc.gov/vocabulary/preservation/eventRelatedAgentRole.nt', format: 'application/n-triples' },
]; // prettier-ignore

/**
 * Downloads a vocabulary's RDF.
 *
 * @param {{source: string, format: string}} vocabulary The vocabulary.
 * @returns {Promise<string>} The document text.
 */
async function download(vocabulary) {
  const response = await fetch(vocabulary.source, {
    headers: { Accept: vocabulary.format, 'User-Agent': 'JSON-Glass vocabulary generator' },
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!response.ok) throw new Error(`${vocabulary.source} answered HTTP ${response.status}`);
  return response.text();
}

/**
 * Parses RDF text and returns the IRIs of every triple's subject.
 *
 * @param {string} text The document.
 * @param {string} format Its media type.
 * @param {string} base The base IRI for relative references.
 * @returns {Promise<Set<string>>} The subject IRIs.
 */
function subjectsOf(text, format, base) {
  if (format !== 'application/rdf+xml') {
    // Turtle is a superset of N-Triples and tolerates the relative IRIs some sources contain.
    const quads = new Parser({ format: 'text/turtle', baseIRI: base }).parse(text);
    return Promise.resolve(new Set(quads.filter((q) => q.subject.termType === 'NamedNode').map((q) => q.subject.value)));
  }
  return new Promise((done, fail) => {
    const subjects = new Set();
    Readable.from([text])
      .pipe(new RdfXmlParser({ baseIRI: base }))
      .on('data', (quad) => quad.subject.termType === 'NamedNode' && subjects.add(quad.subject.value))
      .on('error', fail)
      .on('end', () => done(subjects));
  });
}

/**
 * Reduces subject IRIs to the local names directly under one of `namespaces`.
 *
 * @param {Set<string>} subjects The subject IRIs.
 * @param {string[]} namespaces The namespaces.
 * @returns {string[]} The sorted local names.
 */
function localNames(subjects, namespaces) {
  const names = new Set();
  for (const iri of subjects) {
    const namespace = namespaces.find((ns) => iri.startsWith(ns));
    const local = namespace ? iri.slice(namespace.length) : '';
    if (local && !/[/#]/.test(local)) names.add(local);
  }
  return [...names].sort();
}

/**
 * Returns the IRIs the term definitions of bundled contexts map to. The files are read
 * together, in order, so a context can use prefixes that one it imports defines (security v2
 * uses `sec:` from v1).
 *
 * @param {string[]} files Context files in crates/json-glass-core/contexts.
 * @returns {Set<string>} The IRIs.
 */
function contextIris(files) {
  const definitions = files.flatMap((file) => {
    const raw = JSON.parse(readFileSync(join(CONTEXTS, file), 'utf8'))['@context'];
    const objects = (Array.isArray(raw) ? raw : [raw]).filter((item) => item && typeof item === 'object');
    return objects.flatMap((object) => Object.entries(object).filter(([key]) => !key.startsWith('@')));
  });
  const target = ([, value]) => (typeof value === 'string' ? value : (value?.['@id'] ?? value?.['@reverse']));
  const prefixes = new Map(definitions.filter(([, v]) => typeof v === 'string' && /[#/]$/.test(v)));
  const expand = (value) => {
    const [prefix, ...rest] = value.split(':');
    return prefixes.has(prefix) && !rest.join(':').startsWith('//') ? prefixes.get(prefix) + rest.join(':') : value;
  };
  return new Set(
    definitions
      .map(target)
      .filter((value) => typeof value === 'string' && !value.startsWith('@'))
      .map(expand),
  );
}

/**
 * Builds one vocabulary's entry for terms.json.
 *
 * @param {object} vocabulary The vocabulary.
 * @returns {Promise<{name: string, namespaces: string[], source: string, terms: string[]}>} The entry.
 */
async function listTerms(vocabulary) {
  const { name, namespaces, source } = vocabulary;
  const listed = vocabulary.terms ?? localNames(await subjectsOf(await download(vocabulary), vocabulary.format, source), namespaces);
  const fromContexts = localNames(contextIris(vocabulary.contexts ?? []), namespaces);
  const terms = [...new Set([...listed, ...fromContexts])];
  if (terms.length === 0) throw new Error(`${name}: no terms found in ${source}`);
  console.log(`${name}: ${terms.length} terms`);
  return { name, namespaces, source, terms: [...terms].sort() };
}

const vocabularies = [];
for (const vocabulary of VOCABULARIES) vocabularies.push(await listTerms(vocabulary));
const retrieved = new Date().toISOString().slice(0, 10);
const lines = vocabularies.map((v) => `    ${JSON.stringify(v)}`);
writeFileSync(OUTPUT, `{\n  "retrieved": "${retrieved}",\n  "vocabularies": [\n${lines.join(',\n')}\n  ]\n}\n`);
console.log(`Wrote ${OUTPUT}`);
