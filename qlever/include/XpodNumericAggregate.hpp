#ifndef XPOD_NUMERIC_AGGREGATE_HPP
#define XPOD_NUMERIC_AGGREGATE_HPP

#include "XpodNumericLiteralCompare.hpp"

#include <cstdint>

namespace xpod::qlever::numeric_literal {

struct AggregateLiteral {
  std::string lexical;
  std::string_view datatype;
};

class NumericAggregate {
 public:
  void add(std::string_view lexical, std::string_view datatype) {
    if (invalid_) {
      return;
    }
    const auto local = detail::xsdDatatypeLocalName(datatype);
    const auto kind = detail::xsdNumericKind(datatype);
    if (kind == detail::XsdNumericKind::kFloating) {
      if (local == "float") {
        if (auto number = castFloatingLexical<float>(lexical)) {
          addFloating(*number, Kind::Float);
          return;
        }
      } else if (auto number = castFloatingLexical<double>(lexical)) {
        addFloating(*number, Kind::Double);
        return;
      }
      reject();
      return;
    }

    detail::NormalizedDecimal exact;
    const bool decimal = kind == detail::XsdNumericKind::kDecimal;
    const bool valid =
        decimal ? detail::normalizeDecimalLiteral(lexical, exact)
                : kind == detail::XsdNumericKind::kInteger &&
                      detail::normalizeIntegerLiteral(lexical, datatype, exact);
    if (!valid) {
      reject();
      return;
    }
    // Keep sums at both binary precisions until the final promoted type is
    // known. In the absence of float or double the decimal digits remain exact.
    const auto floatValue = castFloatingLexical<float>(lexical);
    const auto doubleValue = castFloatingLexical<double>(lexical);
    if (!floatValue || !doubleValue) {
      reject();
      return;
    }
    floatSum_ += *floatValue;
    doubleSum_ += *doubleValue;
    ++count_;
    if (kind_ <= Kind::Decimal) {
      const auto point = lexical.find('.');
      const size_t scale =
          point == std::string_view::npos ? 0 : lexical.size() - point - 1;
      addExact(exact, scale);
      if (decimal) {
        kind_ = Kind::Decimal;
      }
    }
  }

  void reject() noexcept { invalid_ = true; }
  void addUnbound() noexcept { unbound_ = true; }

  std::optional<AggregateLiteral> result(bool average) const {
    if (invalid_ || (unbound_ && (!average || count_ != 0))) {
      return std::nullopt;
    }
    constexpr std::string_view integer =
        "http://www.w3.org/2001/XMLSchema#integer";
    constexpr std::string_view decimal =
        "http://www.w3.org/2001/XMLSchema#decimal";
    if (count_ == 0) {
      return AggregateLiteral{"0", integer};
    }
    if (kind_ == Kind::Float) {
      const float value =
          average ? floatSum_ / static_cast<float>(count_) : floatSum_;
      return AggregateLiteral{formatFloatingLexical(value),
                              "http://www.w3.org/2001/XMLSchema#float"};
    }
    if (kind_ == Kind::Double) {
      const double value =
          average ? doubleSum_ / static_cast<double>(count_) : doubleSum_;
      return AggregateLiteral{formatFloatingLexical(value),
                              "http://www.w3.org/2001/XMLSchema#double"};
    }

    // Match the embedded RDF engine's precision for repeating decimal averages.
    constexpr size_t averageExtraScale = 24;
    const std::string digits = average
        ? divideRounded(digits_ + std::string(averageExtraScale, '0'), count_)
        : digits_;
    const size_t scale = scale_ + (average ? averageExtraScale : 0);
    return AggregateLiteral{decimalLexical(digits, scale, negative_),
                            average || kind_ == Kind::Decimal ? decimal : integer};
  }

 private:
  enum class Kind { Integer, Decimal, Float, Double };

  void addFloating(double value, Kind kind) noexcept {
    ++count_;
    floatSum_ += static_cast<float>(value);
    doubleSum_ += value;
    kind_ = std::max(kind_, kind);
  }

  static void trimLeadingZeroes(std::string& digits) {
    const auto start = digits.find_first_not_of('0');
    if (start == std::string::npos) {
      digits = "0";
    } else {
      digits.erase(0, start);
    }
  }

  // Both operands are nonnegative and at the same scale. Subtraction requires
  // the left magnitude to be at least the right magnitude.
  static std::string combineDigits(std::string left, std::string_view right,
                                   bool subtract) {
    const size_t width = std::max(left.size(), right.size());
    left.insert(0, width - left.size(), '0');
    int carry = 0;
    for (size_t offset = 0; offset < width; ++offset) {
      const size_t digit = width - 1 - offset;
      const int operand =
          offset < right.size() ? right[right.size() - 1 - offset] - '0' : 0;
      int sum = left[digit] - '0' + carry + (subtract ? -operand : operand);
      carry = (sum < 0) ? -1 : sum / 10;
      if (sum < 0) {
        sum += 10;
      }
      left[digit] = static_cast<char>('0' + sum % 10);
    }
    if (carry == 1) {
      left.insert(left.begin(), '1');
    }
    trimLeadingZeroes(left);
    return left;
  }

  void addExact(const detail::NormalizedDecimal& value, size_t inputScale) {
    const size_t scale = std::max(scale_, inputScale);
    digits_.append(scale - scale_, '0');
    trimLeadingZeroes(digits_);
    scale_ = scale;

    std::string input = value.whole + value.fractional;
    input.append(scale - value.fractional.size(), '0');
    trimLeadingZeroes(input);
    const bool subtract = negative_ != value.negative;
    if (subtract && (input.size() > digits_.size() ||
                     (input.size() == digits_.size() && input > digits_))) {
      digits_ = combineDigits(std::move(input), digits_, true);
      negative_ = value.negative;
    } else {
      digits_ = combineDigits(std::move(digits_), input, subtract);
    }
    if (digits_ == "0") {
      negative_ = false;
    }
  }

  // Long division keeps only the remainder from the previous digit. Use a
  // wider intermediate because multiplying even a uint64_t remainder by 10
  // before subtracting the divisor can overflow.
  static std::string divideRounded(std::string digits, uint64_t count) {
    uint64_t remainder = 0;
    for (char& digit : digits) {
      __extension__ using Wide = unsigned __int128;
      const Wide combined = static_cast<Wide>(remainder) * 10 + (digit - '0');
      digit = static_cast<char>('0' + combined / count);
      remainder = static_cast<uint64_t>(combined % count);
    }
    trimLeadingZeroes(digits);
    const auto complement = count - remainder;
    if (remainder > complement ||
        (remainder == complement && (digits.back() - '0') % 2 != 0)) {
      digits = combineDigits(std::move(digits), "1", false);
    }
    return digits;
  }

  static std::string decimalLexical(std::string digits, size_t scale,
                                    bool negative) {
    if (digits == "0") {
      return digits;
    }
    while (scale > 0 && digits.back() == '0') {
      digits.pop_back();
      --scale;
    }
    if (scale > 0) {
      if (scale >= digits.size()) {
        digits.insert(0, scale - digits.size() + 1, '0');
      }
      digits.insert(digits.size() - scale, 1, '.');
    }
    if (negative) {
      digits.insert(0, 1, '-');
    }
    return digits;
  }

  Kind kind_ = Kind::Integer;
  std::string digits_ = "0";
  size_t scale_ = 0;
  bool negative_ = false;
  float floatSum_ = 0;
  double doubleSum_ = 0;
  uint64_t count_ = 0;
  bool invalid_ = false;
  bool unbound_ = false;
};

}  // namespace xpod::qlever::numeric_literal

#endif  // XPOD_NUMERIC_AGGREGATE_HPP
