#ifndef XPOD_QLEVER_NUMERIC_AGGREGATE_HPP
#define XPOD_QLEVER_NUMERIC_AGGREGATE_HPP

#include "../../include/XpodNumericAggregate.hpp"
#include "XpodQleverPhysicalValueIdContextBridge.hpp"

namespace xpod::qlever {

class NativeNumericAggregate {
 public:
  void add(const sparqlExpression::IdOrLocalVocabEntry& value,
           const sparqlExpression::EvaluationContext& context) {
    std::visit([&](const auto& operand) { addOperand(operand, context); }, value);
  }

  Id result(bool average, const LocalVocabContext& context,
            LocalVocab& vocab) const {
    using ad_utility::triple_component::Iri;
    using ad_utility::triple_component::LiteralOrIri;
    const auto aggregate = numeric_.result(average);
    if (!aggregate) {
      return Id::makeUndefined();
    }
    if (aggregate->datatype == "http://www.w3.org/2001/XMLSchema#integer") {
      int64_t number = 0;
      constexpr int64_t limit = int64_t{1} << (Id::numDataBits - 1);
      if (parseInt64Literal(aggregate->lexical, number) &&
          number >= -limit && number < limit) {
        return Id::makeFromInt(number);
      }
    }
    auto literal = LiteralOrIri::literalWithoutQuotes(
        aggregate->lexical, Iri::fromIrirefWithoutBrackets(aggregate->datatype));
    return Id::makeFromLocalVocabIndex(
        vocab.getIndexAndAddIfNotContained(
            LocalVocabEntry{std::move(literal), context}));
  }

 private:
  void addOperand(const LocalVocabEntry& entry,
                  const sparqlExpression::EvaluationContext&) {
    const auto& term = entry.asLiteralOrIri();
    if (!term.isLiteral() || !term.hasDatatype()) {
      numeric_.reject();
      return;
    }
    numeric_.add(asStringViewUnsafe(term.getLiteralContent()),
                 asStringViewUnsafe(term.getDatatype()));
  }

  void addOperand(Id id, const sparqlExpression::EvaluationContext& context) {
    if (auto entry = physicalValueIdEntry(
            id, context._qec.xpodPhysicalIndex(), context.getLocalVocabContext())) {
      addOperand(*entry, context);
      return;
    }
    switch (id.getDatatype()) {
      case Datatype::Int:
        numeric_.add(std::to_string(id.getInt()),
                     "http://www.w3.org/2001/XMLSchema#integer");
        return;
      case Datatype::Double:
        addInlineNumber(id.getDouble());
        return;
      case Datatype::LocalVocabIndex:
        addOperand(context._localVocab.getWord(id.getLocalVocabIndex()), context);
        return;
      case Datatype::Undefined:
        numeric_.addUnbound();
        return;
      default:
        numeric_.reject();
    }
  }

  void addInlineNumber(double number) {
    if (!std::isfinite(number)) {
      numeric_.add(numeric_literal::formatFloatingLexical(number),
                   XSD_DOUBLE_TYPE);
      return;
    }
    // The upstream inline Double ID is exported as a decimal. Preserve that
    // category for operands where the original RDF datatype is unavailable.
    std::array<char, 768> buffer{};
    const auto [end, error] = std::to_chars(
        buffer.data(), buffer.data() + buffer.size(), number, std::chars_format::fixed);
    if (error != std::errc{}) {
      numeric_.reject();
      return;
    }
    numeric_.add(std::string_view(buffer.data(), end - buffer.data()),
                 XSD_DECIMAL_TYPE);
  }

  numeric_literal::NumericAggregate numeric_;
};

}  // namespace xpod::qlever

#endif  // XPOD_QLEVER_NUMERIC_AGGREGATE_HPP
