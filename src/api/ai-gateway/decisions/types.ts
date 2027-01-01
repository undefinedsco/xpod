/** `decisions` is the OpenAI format, `systemone` the one of Jev and Bailian. */
export type DecisionWireFormat = 'decisions' | 'systemone';

export interface DecisionPredicateQuestion {
  id: string;
  type: 'predicate';
  instructions: string;
  /** What yes and no mean here. */
  criteria?: { yes?: string; no?: string };
}

export interface DecisionChoice {
  value: string | boolean;
  description?: string;
}

export interface DecisionChoiceQuestion {
  id: string;
  type: 'choice';
  instructions: string;
  choices: DecisionChoice[];
}

export interface DecisionLevel {
  label: string;
  description?: string;
}

export interface DecisionScoreQuestion {
  id: string;
  type: 'score';
  instructions: string;
  /** Lowest first. */
  levels: DecisionLevel[];
}

export type DecisionQuestion =
  | DecisionPredicateQuestion
  | DecisionChoiceQuestion
  | DecisionScoreQuestion;

export interface DecisionRequest {
  model: string;
  /** Text, messages in the OpenAI format, or structured evidence of an internal caller. */
  input: unknown;
  questions: DecisionQuestion[];
  metadata?: Record<string, unknown>;
  explicitCredentialId?: string;
}

export interface DecisionPredicateAnswer {
  id: string;
  type: 'predicate';
  /** That the answer is yes. */
  probability: number;
}

export interface DecisionChoiceAnswer {
  id: string;
  type: 'choice';
  choice: string | boolean;
  probabilities: Array<{ value: string | boolean; probability: number }>;
  confidence: number;
}

export interface DecisionScoreAnswer {
  id: string;
  type: 'score';
  /** The index of the level, weighted by probability. */
  score: number;
  probabilities: Array<{ value: number; label: string; probability: number }>;
  confidence: number;
}

/** The model would not answer this question. */
export interface DecisionRefusal {
  id: string;
  type: 'refusal';
}

export type DecisionAnswer =
  | DecisionPredicateAnswer
  | DecisionChoiceAnswer
  | DecisionScoreAnswer
  | DecisionRefusal;

export interface DecisionUsage {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
}

export interface DecisionResponse {
  id: string;
  model: string;
  answers: DecisionAnswer[];
  usage: DecisionUsage;
}
