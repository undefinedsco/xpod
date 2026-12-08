#ifndef XPOD_QLEVER_PHYSICAL_BIND_CONTEXT_BRIDGE_HPP
#define XPOD_QLEVER_PHYSICAL_BIND_CONTEXT_BRIDGE_HPP

#include "XpodQleverPhysicalIndex.hpp"

#include <algorithm>
#include <cstdint>
#include <optional>
#include <span>
#include <stdexcept>
#include <string>
#include <string_view>
#include <unordered_map>
#include <vector>

namespace xpod::qlever {

template <typename CheckCancellation>
void resolvePhysicalBindIntegers(const QueryExecutionContext& context,
                                 std::span<Id> column,
                                 CheckCancellation checkCancellation) {
  const auto* index = context.xpodPhysicalIndex();
  if (index == nullptr) {
    return;
  }

  // A computed integer can join a stored term only when its canonical lexical
  // form and datatype match. Numeric equality would also join "02" and xsd:int.
  constexpr std::string_view datatype =
      "http://www.w3.org/2001/XMLSchema#integer";
  constexpr size_t batch_size = 1024;
  for (size_t start = 0; start < column.size(); start += batch_size) {
    checkCancellation();
    const auto batch =
        column.subspan(start, std::min(batch_size, column.size() - start));
    std::unordered_map<int64_t, size_t> positions;
    std::vector<std::string> lexicals;
    for (const Id id : batch) {
      if (id.getDatatype() == Datatype::Int &&
          positions.try_emplace(id.getInt(), lexicals.size()).second) {
        lexicals.push_back(std::to_string(id.getInt()));
      }
    }
    if (lexicals.empty()) {
      continue;
    }

    std::vector<xpod_rdf_term> terms;
    terms.reserve(lexicals.size());
    for (const auto& lexical : lexicals) {
      terms.push_back({XPOD_RDF_TERM_LITERAL,
                       {lexical.data(), lexical.size()},
                       {datatype.data(), datatype.size()},
                       {}});
    }
    const auto lookup = index->lookupTerms(terms.data(), terms.size());
    if (lookup.status != XPOD_RDF_STATUS_OK) {
      throw std::runtime_error("Physical BIND integer lookup failed");
    }

    std::vector<std::optional<Id>> resolved(terms.size());
    for (size_t i = 0; i < terms.size(); ++i) {
      if (lookup.statuses[i] == XPOD_RDF_STATUS_NOT_FOUND) {
        continue;
      }
      uint64_t bits = 0;
      if (lookup.statuses[i] != XPOD_RDF_STATUS_OK ||
          index->encodeQleverId(lookup.keys[i], bits) != XPOD_RDF_STATUS_OK) {
        throw std::runtime_error("Physical BIND integer encoding failed");
      }
      resolved[i] = Id::fromBits(bits);
    }
    for (Id& id : batch) {
      if (id.getDatatype() == Datatype::Int) {
        id = resolved[positions.at(id.getInt())].value_or(id);
      }
    }
  }
}

}  // namespace xpod::qlever

#endif
