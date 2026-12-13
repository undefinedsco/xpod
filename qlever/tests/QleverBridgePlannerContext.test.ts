import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'bun:test';
import {
  fakeCancellationHandleHeader,
  fakeEncodedIriManagerHeader,
  fakeExportIdsHeader,
  fakeExternalValuesHeader,
  fakeExternalValuesParsedQueryHeader,
  fakeJoinHeader,
  fakeRdfParserHeader,
  fakeSparqlTripleHeader,
  fakeTokenizerCtreHeader,
} from './qleverFakeHeaders';
import { qleverNativeIncludeArgs } from './qleverTestEnv';

const repoRoot = path.resolve(__dirname, '../..');
const bridgeSource = path.join(repoRoot, 'qlever/qlever_adapter/src/XpodQleverBridge.cpp');

function hasCxx(): boolean {
  try {
    execFileSync('/usr/bin/env', ['c++', '--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

describe('QLever bridge planner context', () => {
  it('uses an internal QueryExecutionContext planner without exposing it through the C ABI', async () => {
    expect(hasCxx(), 'c++ compiler is required for native planner context check').toBe(true);

    const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-qlever-bridge-qec-'));
    try {
      const qleverSource = path.join(root, 'qlever');
      await mkdir(path.join(qleverSource, 'src/libqlever'), { recursive: true });
      await mkdir(path.join(qleverSource, 'src/parser'), { recursive: true });
      await mkdir(path.join(qleverSource, 'src/engine/idTable'), { recursive: true });
      await mkdir(path.join(qleverSource, 'src/engine'), { recursive: true });
      await mkdir(path.join(qleverSource, 'src/global'), { recursive: true });
      await mkdir(path.join(qleverSource, 'src/index'), { recursive: true });
      await mkdir(path.join(qleverSource, 'src/util'), { recursive: true });
      await writeFile(path.join(qleverSource, 'src/libqlever/Qlever.h'), '#pragma once\n', 'utf8');
      const plannerContextParsedQuery = fakeExternalValuesParsedQueryHeader.replace(
        '  static ParsedQuery minimalSelect() {',
        `  static ParsedQuery plannerContextSelect() {
    auto query = predicateIriSelect();
    query.select_clause_.setSelected({Variable{"?o"}, Variable{"?s"}, Variable{"?missing"}});
    return query;
  }
  static ParsedQuery minimalSelect() {`,
      );
      await writeFile(path.join(qleverSource, 'src/parser/ParsedQuery.h'), plannerContextParsedQuery, 'utf8');
      await writeFile(path.join(qleverSource, 'src/parser/ExternalValuesQuery.h'), '#pragma once\n#include "parser/ParsedQuery.h"\n', 'utf8');
      await writeFile(path.join(qleverSource, 'src/parser/RdfParser.h'), fakeRdfParserHeader, 'utf8');
      await writeFile(path.join(qleverSource, 'src/parser/SparqlTriple.h'), fakeSparqlTripleHeader, 'utf8');
      await writeFile(path.join(qleverSource, 'src/parser/SparqlParser.h'), '#pragma once\n#include <string>\n#include <vector>\n#include "parser/ParsedQuery.h"\nclass EncodedIriManager;\nnamespace ad_utility { class BlankNodeManager; }\nclass SparqlParser { public: static ParsedQuery parseQuery(const void*, const std::string& query) { return query.find("?missing") == std::string::npos ? ParsedQuery::minimalSelect() : ParsedQuery::plannerContextSelect(); } static std::vector<ParsedQuery> parseUpdate(ad_utility::BlankNodeManager*, EncodedIriManager*, std::string) { return {}; } };\n', 'utf8');
      await writeFile(path.join(qleverSource, 'src/parser/TokenizerCtre.h'), fakeTokenizerCtreHeader, 'utf8');
      await writeFile(path.join(qleverSource, 'src/util/CancellationHandle.h'), fakeCancellationHandleHeader, 'utf8');
      await writeFile(path.join(qleverSource, 'src/engine/ExternalValues.h'), fakeExternalValuesHeader, 'utf8');
      await writeFile(path.join(qleverSource, 'src/engine/QueryExecutionContext.h'), `
#pragma once
class QueryExecutionContext {
 public:
  bool ready = true;
  bool sparseResult = false;
};
`, 'utf8');
      await writeFile(path.join(qleverSource, 'src/engine/QueryExecutionTree.h'), `
#pragma once
#include <cstddef>
#include <memory>
#include <string>
#include <vector>
#include "engine/Result.h"
#include "global/Id.h"
class Operation;
class QueryExecutionTree {
 public:
  QueryExecutionTree() = default;
  explicit QueryExecutionTree(std::shared_ptr<Operation> root) : root_(root) {}
  bool isEmpty() const { return root_ == nullptr; }
  std::shared_ptr<Operation> getRootOperation() const { return root_; }
  const std::string& getDescriptor() const { return descriptor_; }
  size_t getResultWidth() const { return 2; }
  std::vector<ColumnIndex> resultSortedOn() const { return {0}; }
  std::shared_ptr<Result> getResult(bool) const {
    IdTable table(2);
    table.push_back({Id::fromBits(30), Id::fromBits(10)});
    table.push_back({Id::makeUndefined(), Id::fromBits(11)});
    return std::make_shared<Result>(
        std::move(table), std::vector<ColumnIndex>{0}, LocalVocab{});
  }
 private:
  std::shared_ptr<Operation> root_;
  std::string descriptor_;
};
`, 'utf8');
      await writeFile(path.join(qleverSource, 'src/engine/Operation.h'), `
#pragma once
#include <string>
#include <utility>
#include <vector>
#include "engine/QueryExecutionTree.h"
#include "global/Id.h"
#include "parser/ParsedQuery.h"
struct ColumnIndexAndTypeInfo { ColumnIndex columnIndex_; };
using VariableToColumnMap = std::vector<std::pair<Variable, ColumnIndexAndTypeInfo>>;
class ExternalValues;
class Operation {
 public:
  virtual ~Operation() = default;
  virtual std::string getDescriptor() const = 0;
  virtual size_t getResultWidth() const = 0;
  const std::vector<ColumnIndex>& getResultSortedOn() const {
    sorted_cache_ = resultSortedOn();
    return sorted_cache_;
  }
  virtual std::vector<QueryExecutionTree*> getChildren() { return {}; }
  std::vector<const QueryExecutionTree*> getChildren() const { return {}; }
  virtual void getExternalValues(std::vector<ExternalValues*>&) {}
  virtual const VariableToColumnMap& getExternallyVisibleVariableColumns() const {
    static const VariableToColumnMap empty{};
    return empty;
  }
 protected:
  virtual std::vector<ColumnIndex> resultSortedOn() const = 0;
 private:
  mutable std::vector<ColumnIndex> sorted_cache_;
};
`, 'utf8');
      await writeFile(path.join(qleverSource, 'src/engine/IndexScan.h'), `
#pragma once
#include <string>
#include <variant>
#include <vector>
#include "engine/Operation.h"
#include "index/Permutation.h"
#include "parser/SparqlTriple.h"
class GraphFilter {
 public:
  struct AllTag {};
  using FilterType =
      std::variant<AllTag, TripleComponent, std::vector<TripleComponent>>;
  bool areAllGraphsAllowed() const { return true; }
  const FilterType& xpodPhysicalFilterType() const { return filter_; }
 private:
  FilterType filter_{AllTag{}};
};
class IndexScan final : public Operation {
 public:
  IndexScan()
      : subject_(Variable{"?s"}),
        predicate_(TripleComponent::Iri{"<urn:p>"}),
        object_(Variable{"?o"}),
        permutation_(Permutation::Enum::POS) {}
  const TripleComponent& subject() const { return subject_; }
  const TripleComponent& predicate() const { return predicate_; }
  const TripleComponent& object() const { return object_; }
  const Permutation& permutation() const { return permutation_; }
  const std::vector<ColumnIndex>& additionalColumns() const { return additional_columns_; }
  const std::vector<Variable>& additionalVariables() const { return additional_variables_; }
  const GraphFilter& graphsToFilter() const { return graph_filter_; }
  const VariableToColumnMap& getExternallyVisibleVariableColumns() const override {
    variable_columns_.clear();
    variable_columns_.push_back({Variable{"?o"}, {0}});
    variable_columns_.push_back({Variable{"?s"}, {1}});
    return variable_columns_;
  }
  std::string getDescriptor() const override { return "QEC planner POS ?s <urn:p> ?o"; }
  size_t getResultWidth() const override { return 2; }
 protected:
  std::vector<ColumnIndex> resultSortedOn() const override { return {0, 1}; }
 private:
  TripleComponent subject_;
  TripleComponent predicate_;
  TripleComponent object_;
  Permutation permutation_;
  std::vector<ColumnIndex> additional_columns_;
  std::vector<Variable> additional_variables_;
  GraphFilter graph_filter_;
  mutable VariableToColumnMap variable_columns_;
};
`, 'utf8');
      await writeFile(path.join(qleverSource, 'src/engine/Join.h'), fakeJoinHeader, 'utf8');
      await writeFile(path.join(qleverSource, 'src/engine/QueryPlanner.h'), `
#pragma once
#include <memory>
#include "engine/IndexScan.h"
#include "engine/QueryExecutionContext.h"
#include "engine/QueryExecutionTree.h"
#include "parser/ParsedQuery.h"
#include "util/CancellationHandle.h"
class SparseResultOperation final : public Operation {
 public:
  std::string getDescriptor() const override { return "sparse native result"; }
  size_t getResultWidth() const override { return 2; }
  const VariableToColumnMap& getExternallyVisibleVariableColumns() const override {
    return columns_;
  }
 protected:
  std::vector<ColumnIndex> resultSortedOn() const override { return {}; }
 private:
  VariableToColumnMap columns_{{Variable{"?o"}, {1}}, {Variable{"?s"}, {1}}};
};
class QueryPlanner {
 public:
  QueryPlanner(QueryExecutionContext* qec, ad_utility::SharedCancellationHandle)
      : qec_(qec) {}
  QueryExecutionTree createExecutionTree(ParsedQuery&, bool = false) {
    if (qec_ == nullptr || !qec_->ready) {
      return QueryExecutionTree();
    }
    if (qec_->sparseResult) {
      return QueryExecutionTree(std::make_shared<SparseResultOperation>());
    }
    return QueryExecutionTree(std::make_shared<IndexScan>());
  }
 private:
  QueryExecutionContext* qec_;
};
`, 'utf8');
      await writeFile(path.join(qleverSource, 'src/engine/idTable/IdTable.h'), `
#pragma once
#include <cstddef>
#include <vector>
#include "global/Id.h"
class IdTable {
 public:
  explicit IdTable(size_t width) : width_(width) {}
  size_t numColumns() const { return width_; }
  size_t numRows() const { return rows_.size(); }
  void push_back(const std::vector<Id>& row) { rows_.push_back(row); }
  const Id& operator()(size_t row, size_t column) const { return rows_[row][column]; }
 private:
  size_t width_;
  std::vector<std::vector<Id>> rows_;
};
`, 'utf8');
      await writeFile(path.join(qleverSource, 'src/engine/RuntimeInformation.h'), '#pragma once\n', 'utf8');
      await writeFile(path.join(qleverSource, 'src/engine/Result.h'), `
#pragma once
#include <utility>
#include <vector>
#include "engine/idTable/IdTable.h"
#include "global/Id.h"
#include "index/LocalVocab.h"
class Result {
 public:
  Result(IdTable table, std::vector<ColumnIndex> sortedBy, LocalVocab&&)
      : table_(std::move(table)), sortedBy_(std::move(sortedBy)) {}
  const IdTable& idTable() const { return table_; }
  const std::vector<ColumnIndex>& sortedBy() const { return sortedBy_; }
 private:
  IdTable table_;
  std::vector<ColumnIndex> sortedBy_;
};
`, 'utf8');
      await writeFile(path.join(qleverSource, 'src/global/Id.h'), `
#pragma once
#include <cstdint>
using ColumnIndex = uint64_t;
class Id {
 public:
  static Id fromBits(uint64_t bits) { return Id(bits); }
  static Id makeUndefined() { return Id(0); }
  static Id makeFromLocalVocabIndex(uint64_t index) { return Id(index); }
  bool isUndefined() const { return bits_ == 0; }
  uint64_t getBits() const { return bits_; }
 private:
  explicit Id(uint64_t bits) : bits_(bits) {}
  uint64_t bits_;
};
`, 'utf8');
      await writeFile(path.join(qleverSource, 'src/index/Index.h'), '#pragma once\n', 'utf8');
      await writeFile(path.join(qleverSource, 'src/index/EncodedIriManager.h'), fakeEncodedIriManagerHeader, 'utf8');
      await writeFile(path.join(qleverSource, 'src/index/ExportIds.h'), fakeExportIdsHeader, 'utf8');
      await writeFile(path.join(qleverSource, 'src/index/LocalVocab.h'), `
#pragma once
#include <string>
#include <utility>
#include <vector>
class LocalVocabEntry {
 public:
  static LocalVocabEntry literal(std::string value) {
    LocalVocabEntry entry;
    entry.value_ = std::move(value);
    return entry;
  }
  const std::string& value() const { return value_; }
 private:
  std::string value_;
};
class LocalVocab {
 public:
  LocalVocab clone() const { return *this; }
  uint64_t getIndexAndAddIfNotContained(const LocalVocabEntry& entry) {
    words_.push_back(entry.value());
    return words_.size() - 1;
  }
 private:
  std::vector<std::string> words_;
};
`, 'utf8');
      await writeFile(path.join(qleverSource, 'src/index/Permutation.h'), `
#pragma once
class Permutation {
 public:
  enum struct Enum { PSO, POS, SPO, SOP, OPS, OSP };
  explicit Permutation(Enum value = Enum::SPO) : value_(value) {}
  Enum permutation() const { return value_; }
 private:
  Enum value_;
};
`, 'utf8');

      const smoke = path.join(root, 'bridge_planner_context_smoke.cpp');
      const binary = path.join(root, 'bridge_planner_context_smoke');
      await writeFile(smoke, `
#include <string_view>
#include "XpodQleverBridge.hpp"

static xpod_rdf_status encode(void*, xpod_rdf_term_key term, uint64_t* out_bits) {
  *out_bits = term;
  return XPOD_RDF_STATUS_OK;
}

static xpod_rdf_status decode(void*, uint64_t bits, xpod_rdf_term_key* out_term) {
  *out_term = bits;
  return XPOD_RDF_STATUS_OK;
}

static xpod_rdf_status lookup_terms(
    void*,
    const xpod_rdf_term* terms,
    size_t term_count,
    const xpod_rdf_snapshot*,
    xpod_rdf_term_key* out_keys,
    xpod_rdf_status* out_statuses) {
  if (term_count != 1) return XPOD_RDF_STATUS_BACKEND_ERROR;
  if (terms[0].kind != XPOD_RDF_TERM_IRI) return XPOD_RDF_STATUS_BACKEND_ERROR;
  const std::string_view value(terms[0].value.data, terms[0].value.size);
  if (value == "urn:p") {
    out_keys[0] = 20;
  } else if (value == "http://qlever.cs.uni-freiburg.de/builtin-functions/default-graph") {
    out_keys[0] = 40;
  } else {
    return XPOD_RDF_STATUS_BACKEND_ERROR;
  }
  out_statuses[0] = XPOD_RDF_STATUS_OK;
  return XPOD_RDF_STATUS_OK;
}

static xpod_rdf_status resolve_terms(
    void*,
    const xpod_rdf_term_key* keys,
    size_t key_count,
    const xpod_rdf_snapshot*,
    xpod_rdf_term* out_terms,
    xpod_rdf_status* out_statuses) {
  static const char s[] = "urn:s";
  static const char s2[] = "urn:s2";
  static const char p[] = "urn:p";
  static const char o[] = "urn:o";
  for (size_t i = 0; i < key_count; ++i) {
    out_statuses[i] = XPOD_RDF_STATUS_OK;
    out_terms[i].kind = XPOD_RDF_TERM_IRI;
    if (keys[i] == 10) {
      out_terms[i].value = {s, 5};
    } else if (keys[i] == 11) {
      out_terms[i].value = {s2, 6};
    } else if (keys[i] == 20) {
      out_terms[i].value = {p, 5};
    } else if (keys[i] == 30) {
      out_terms[i].value = {o, 5};
    } else {
      return XPOD_RDF_STATUS_BACKEND_ERROR;
    }
  }
  return XPOD_RDF_STATUS_OK;
}

static xpod_rdf_status estimate_scan(
    void*,
    const xpod_rdf_scan_request*,
    xpod_rdf_estimate* out_estimate) {
  out_estimate->rows = 1;
  out_estimate->confidence = XPOD_RDF_ESTIMATE_EXACT;
  return XPOD_RDF_STATUS_OK;
}

static xpod_rdf_status scan(
    void*,
    const xpod_rdf_scan_request* request,
    xpod_rdf_quad_batch_callback on_batch,
    void* callback_user_data) {
  if (request->permutation == XPOD_RDF_PERM_POSG) {
    if (!request->pattern.has_predicate || request->pattern.predicate != 20) return XPOD_RDF_STATUS_BACKEND_ERROR;
  } else if (request->permutation != XPOD_RDF_PERM_SPOG) {
    return XPOD_RDF_STATUS_BACKEND_ERROR;
  }
  xpod_rdf_quad_key rows[1] = {{10, 20, 30, 40}};
  xpod_rdf_quad_batch batch = {};
  batch.rows = rows;
  batch.row_count = 1;
  return on_batch(callback_user_data, &batch);
}

int main() {
  xpod_rdf_backend_v1 raw_backend = {};
  raw_backend.abi_version = XPOD_RDF_PHYSICAL_BACKEND_ABI_VERSION;
  raw_backend.struct_size = sizeof(xpod_rdf_backend_v1);
  raw_backend.encode_qlever_id = encode;
  raw_backend.decode_qlever_id = decode;
  raw_backend.lookup_terms = lookup_terms;
  raw_backend.resolve_terms = resolve_terms;
  raw_backend.estimate_scan = estimate_scan;
  raw_backend.scan_permutation = scan;
  xpod::rdf::PhysicalBackend backend(&raw_backend);

  xpod_qlever_query_request request = {};
  const std::string_view native_query = "SELECT ?o ?s ?missing WHERE { ?s <urn:p> ?o }";
  request.sparql = {native_query.data(), native_query.size()};
  xpod_qlever_query_result result = {};
  std::string result_storage;
  std::string profile_storage;
  std::string error_storage;
  QueryExecutionContext qec;

  xpod_rdf_status status = xpod::qlever::executeNativeQleverQueryWithPlannerContext(
      backend, {&qec}, request, result, result_storage, profile_storage, error_storage);
  std::string_view profile(result.profile_json.data, result.profile_json.size);
  if (status != XPOD_RDF_STATUS_OK) return 1;
  if (profile.find("\\"descriptor\\":\\"QEC planner POS ?s <urn:p> ?o\\"") == std::string_view::npos) return 2;
  std::string_view body(result.result_json.data, result.result_json.size);
  if (body.find("\\"head\\":{\\"vars\\":[\\"o\\",\\"s\\",\\"missing\\"]}") == std::string_view::npos) return 3;
  if (body.find("\\"missing\\":") != std::string_view::npos) return 11;
  if (body.find("\\"o\\":{\\"type\\":\\"uri\\",\\"value\\":\\"urn:o\\"}") == std::string_view::npos) return 6;
  if (body.find("\\"s\\":{\\"type\\":\\"uri\\",\\"value\\":\\"urn:s\\"}") == std::string_view::npos) return 7;
  if (body.find("\\"s\\":{\\"type\\":\\"uri\\",\\"value\\":\\"urn:s2\\"}") == std::string_view::npos) return 9;
  if (body.find("\\"o\\":{\\"type\\":\\"uri\\",\\"value\\":\\"urn:s2\\"}") != std::string_view::npos) return 10;
  if (body.find("\\"p\\":") != std::string_view::npos) return 8;

  qec.sparseResult = true;
  status = xpod::qlever::executeNativeQleverQueryWithPlannerContext(
      backend, {&qec}, request, result, result_storage, profile_storage, error_storage);
  if (status != XPOD_RDF_STATUS_OK) return 12;
  body = {result.result_json.data, result.result_json.size};
  if (body.find("\\"head\\":{\\"vars\\":[\\"o\\",\\"s\\",\\"missing\\"]}") == std::string_view::npos) return 13;
  if (body.find("\\"o\\":{\\"type\\":\\"uri\\",\\"value\\":\\"urn:s\\"}") == std::string_view::npos) return 14;
  if (body.find("\\"s\\":{\\"type\\":\\"uri\\",\\"value\\":\\"urn:s2\\"}") == std::string_view::npos) return 15;
  if (body.find("urn:o") != std::string_view::npos ||
      body.find("\\"missing\\":") != std::string_view::npos) return 16;

  const std::string_view compatibility_query = "SELECT * WHERE { ?s ?p ?o }";
  request.sparql = {compatibility_query.data(), compatibility_query.size()};
  qec.ready = false;
  status = xpod::qlever::executeBridgeQueryWithPlannerContext(
      backend, &qec, request, result, result_storage, profile_storage, error_storage);
  std::string_view fallback_profile(result.profile_json.data, result.profile_json.size);
  if (status != XPOD_RDF_STATUS_OK) return 4;
  if (fallback_profile.find("\\"descriptor\\":\\"xpod scan ?s ?p ?o\\"") == std::string_view::npos) return 5;
  return 0;
}
`, 'utf8');

      execFileSync('c++', [
        '-std=c++17',
        '-Wall',
        '-Wextra',
        '-Werror',
        '-DXPOD_QLEVER_ADAPTER_ENABLE_QLEVER=1',
        ...qleverNativeIncludeArgs(repoRoot, qleverSource),
        bridgeSource,
        smoke,
        '-o',
        binary,
      ], { stdio: 'pipe' });
      execFileSync(binary, [], { stdio: 'pipe' });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 30_000);
});
