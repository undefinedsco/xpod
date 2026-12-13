import type { Term, Variable } from '@rdfjs/types';

export class RdfSparqlBindings extends Map<Variable, Term> {
  private readonly byName = new Map<string, Term>();

  public constructor(entries: [Variable, Term][]) {
    super(entries);
    for (const [ variable, term ] of entries) {
      this.byName.set(variable.value, term);
    }
  }

  public override get(key: string | Variable): Term | undefined {
    return typeof key === 'string'
      ? this.byName.get(key)
      : this.byName.get(key.value) ?? super.get(key);
  }

  public override has(key: string | Variable): boolean {
    return typeof key === 'string'
      ? this.byName.has(key)
      : this.byName.has(key.value) || super.has(key);
  }
}
