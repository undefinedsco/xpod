/** Capture CSS 8 patcher behavior before installing the deliberately unusable query engine stub. */
import { cssPatcherDataset } from '../../tests/helpers/cssPatcherDataset';
import { createRequire } from 'node:module';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { Parser, Store } from 'n3';
import { translate } from 'sparqlalgebrajs';
import { SparqlUpdatePatcher } from '@solid/community-server/dist/storage/patch/SparqlUpdatePatcher';
import { BasicRepresentation } from '@solid/community-server/dist/http/representation/BasicRepresentation';
import { RepresentationMetadata } from '@solid/community-server/dist/http/representation/RepresentationMetadata';
import { guardedStreamFrom } from '@solid/community-server/dist/util/StreamUtil';

const base = 'http://test.com/foo';
const initial = `@prefix : <http://test.com/> .
:startS1 :startP1 :startO1 . :startS2 :startP2 :startO2 .
:a :p :b . :b :q "B"@en . :a :score 1 . :c :score 2 .
:graph { :named :p :value . }
`;
const queries = [
  '',
  'INSERT DATA { :s1 :p1 :o1 . :s2 :p2 :o2 }',
  'DELETE DATA { :startS1 :startP1 :startO1 }',
  'DELETE WHERE { :startS1 :startP1 :startO1 }',
  'DELETE WHERE { :startS1 :startP1 ?o }',
  'DELETE { :startS1 :startP1 :startO1 } INSERT { :s1 :p1 :o1 } WHERE {}',
  'INSERT DATA { :s1 :p1 :o1 . :s2 :p2 :o2 }; DELETE WHERE { :s1 :p1 :o1 . :startS1 :startP1 :startO1 }',
  'DELETE DATA { :s1 :p1 :o1 . :startS1 :startP1 :startO1 }; INSERT DATA { :s1 :p1 :o1 . :s2 :p2 :o2 }',
  'INSERT DATA { GRAPH :graph { :s1 :p1 :o1 } }',
  'DELETE DATA { GRAPH :graph { :s1 :p1 :o1 } }',
  'DELETE { :s1 :p1 :o1 } INSERT { :s1 :p1 :o1 } WHERE { ?s ?p ?o FILTER (?o > 5) }',
  'INSERT { :s1 :p1 :o1 } WHERE { { :s1 :p1 :o1 } UNION { :s1 :p1 :o2 } }',
  'MOVE DEFAULT TO GRAPH :newGraph',
  'DELETE { ?s :p ?o } INSERT { ?s :joined ?label } WHERE { ?s :p ?o . ?o :q ?label }',
  'INSERT { ?s :copy ?o } WHERE { ?s :score ?o }',
  'DELETE { ?s :missing ?o } INSERT { ?s :new ?o } WHERE { ?s :missing ?o }',
  'INSERT { ?s :again ?o } WHERE { ?s :p ?o . ?s :p ?o }',
  'INSERT { _:b :owner ?s; :value ?value } WHERE { ?s :score ?value }',
  'INSERT DATA { _:b :p "new" . _:b :q "shared" }',
  'INSERT DATA { :a :p :a }; DELETE WHERE { ?x :p ?x }',
  'DELETE WHERE { ?s ?p ?o }',
  'INSERT DATA { <#relative> :p "01"^^<http://www.w3.org/2001/XMLSchema#integer> }',
  'INSERT { ?s :new ?o } WHERE { GRAPH :graph { ?s :p ?o } }',
  'INSERT { :a :p :b } WHERE { OPTIONAL { ?s ?p ?o } }',
  'INSERT { :a :p :b } WHERE { VALUES ?s { :a } }',
  'INSERT { :a :p :b } WHERE { BIND(:a AS ?s) }',
  'CLEAR DEFAULT', 'DROP DEFAULT', 'CREATE GRAPH :newGraph', 'COPY DEFAULT TO GRAPH :newGraph',
  'ADD DEFAULT TO GRAPH :newGraph', 'LOAD <http://test.com/source>',
  'WITH :graph DELETE { ?s ?p ?o } WHERE { ?s ?p ?o }',
  'INSERT { :a :p :b } USING :graph WHERE { ?s ?p ?o }',
  'INSERT DATA { :new :p :v }; CLEAR DEFAULT',
  'INSERT { ?s :seen "yes" } WHERE { GRAPH ?g { ?s :p ?o } }',
  'INSERT { ?s :found ?g } WHERE { GRAPH ?g { ?s :p ?o } }',
  'INSERT { ?s :joined ?o } WHERE { ?s :p _:anonymous . _:anonymous :q ?o }',
  'INSERT { ?s :missing ?unbound } WHERE { ?s :score ?score }',
  'INSERT { ?value :illegal :a } WHERE { ?s :score ?value }',
  'DELETE { ?s :score ?value } INSERT { ?s :score 0 } WHERE { ?s :score ?value }',
  'INSERT DATA { :self :p :self }; INSERT { ?x :equal "yes" } WHERE { ?x :p ?x }',
  'INSERT DATA { _:one :p "first" }; INSERT DATA { _:two :p "second" }',
];
const LegacyPatcher = process.argv[3]
  ? createRequire(path.resolve(process.argv[3], 'package.json'))('@solid/community-server/dist/storage/patch/SparqlUpdatePatcher').SparqlUpdatePatcher as typeof SparqlUpdatePatcher
  : SparqlUpdatePatcher;
const cases = [];
for (const [index, body] of queries.entries()) {
  const query = `PREFIX : <http://test.com/>\n${body}`;
  const store = new Store(new Parser({ format: 'TriG', baseIRI: base }).parse(initial));
  const representation = new BasicRepresentation() as any;
  representation.dataset = store;
  const patch = { algebra: translate(query, { quads: true, baseIRI: base }), data: guardedStreamFrom(query), metadata: new RepresentationMetadata(), binary: true, isEmpty: false } as any;
  const input = { identifier: { path: base }, patch, representation };
  let error;
  let sameRepresentation = false;
  try {
    const patcher = new LegacyPatcher();
    await patcher.canHandle(input);
    sameRepresentation = await patcher.handle(input) === representation;
  } catch (caught: any) { error = { name: caught.name, message: caught.message, statusCode: caught.statusCode }; }
  cases.push({ id: index, query, initial, result: cssPatcherDataset(store.getQuads(null, null, null, null)), error, sameRepresentation });
}
const output = process.argv[2] ?? 'tests/fixtures/pod-sparql/css-patcher.json';
await mkdir(path.dirname(path.resolve(output)), { recursive: true });
await writeFile(output, JSON.stringify({ rawTermEncoding: 'Invalid subject/predicate positions use injective typed term IRIs for RDF canonicalization; raw CSS behavior is preserved.', source: '@solid/community-server 8.0.0-alpha.1 installed original SparqlUpdatePatcher; upstream unit cases plus BGP/default-graph/bnode/composite extensions', base, cases }, null, 2) + '\n');
console.log(JSON.stringify({ cases: cases.length, accepted: cases.filter(item => !item.error).length, rejected: cases.filter(item => item.error).length }));
