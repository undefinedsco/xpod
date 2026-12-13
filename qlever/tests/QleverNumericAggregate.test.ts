import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { it } from 'bun:test';

it('keeps numeric aggregate precision, RDF type promotion, and string casts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'xpod-numeric-aggregate-'));
  try {
    const source = path.join(root, 'aggregate.cpp');
    const binary = path.join(root, 'aggregate');
    await writeFile(source, `
#include "XpodNumericAggregate.hpp"
#include <cassert>

using xpod::qlever::numeric_literal::NumericAggregate;
constexpr std::string_view xsd = "http://www.w3.org/2001/XMLSchema#";

void add(NumericAggregate& aggregate, std::string_view lexical, std::string_view type) {
  aggregate.add(lexical, std::string(xsd) + std::string(type));
}

void expect(const NumericAggregate& aggregate, bool average,
            std::string_view lexical, std::string_view type) {
  const auto result = aggregate.result(average);
  assert(result && result->lexical == lexical &&
         result->datatype == std::string(xsd) + std::string(type));
}

int main() {
  NumericAggregate integers;
  add(integers, "9223372036854775807", "long");
  add(integers, "8", "integer");
  expect(integers, false, "9223372036854775815", "integer");
  expect(integers, true, "4611686018427387907.5", "decimal");

  NumericAggregate exact;
  add(exact, "1000000000000000000000000000000.0000000000000000003", "decimal");
  add(exact, "-1000000000000000000000000000000", "integer");
  expect(exact, false, "0.0000000000000000003", "decimal");
  expect(exact, true, "0.00000000000000000015", "decimal");

  NumericAggregate rounded;
  add(rounded, "-1", "integer");
  add(rounded, "-1", "integer");
  add(rounded, "0", "integer");
  expect(rounded, true, "-0.666666666666666666666667", "decimal");

  NumericAggregate floatSum;
  add(floatSum, "0.1", "float");
  add(floatSum, "0.2", "float");
  expect(floatSum, false, "0.3", "float");
  add(floatSum, "0", "double");
  expect(floatSum, false, "0.30000000447034836", "double");

  NumericAggregate nonfinite;
  add(nonfinite, "INF", "double");
  add(nonfinite, "-INF", "double");
  expect(nonfinite, true, "NaN", "double");

  NumericAggregate invalid;
  add(invalid, "128", "byte");
  assert(!invalid.result(false));

  using xpod::qlever::numeric_literal::castNumericToString;
  auto cast = [](std::string_view lexical, std::string_view type) {
    return castNumericToString(lexical, std::string(xsd) + std::string(type));
  };
  assert(cast("-0002.50000", "decimal") == "-2.5");
  assert(cast("1E0", "double") == "1");
  assert(cast("0E1", "float") == "0");
  assert(cast("1.25", "float") == "1.25");
  assert(cast("1E6", "double") == "1.0E6");
  assert(cast("1E-6", "double") == "0.000001");
  assert(cast("1E-7", "double") == "1.0E-7");
  assert(cast("-0", "double") == "-0");
  assert(cast("INF", "float") == "INF");
  assert(cast("NaN", "double") == "NaN");
  assert(!cast("256", "unsignedByte"));
  assert(!cast("1E0", "decimal"));

  NumericAggregate missing;
  missing.addUnbound();
  expect(missing, true, "0", "integer");
  assert(!missing.result(false));
  add(missing, "1", "integer");
  assert(!missing.result(true));
}
`);
    const include = path.resolve(__dirname, '../include');
    execFileSync('c++', ['-std=c++17', '-Wall', '-Wextra', '-Werror', '-I', include, source, '-o', binary], { stdio: 'pipe' });
    execFileSync(binary, [], { stdio: 'pipe' });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 30_000);
