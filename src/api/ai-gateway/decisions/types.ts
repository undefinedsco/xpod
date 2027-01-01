export type DecisionWireFormat = 'decisions' | 'systemone';

export type DecisionQuestionType = 'noul' | 'choice' | 'score';

export interface DecisionNoulQuestion {
  id: string;
  type: 'noul';
  instructions: string;
  criteria?: {
    yes?: string;
    no?: string;
  };
}

export interface DecisionChoiceQuestion {
  id: string;
  type: 'choice';
  instructions: string;
  options: string[];
  criteria?: Record<string, string>;
}

export interface DecisionScoreQuestion {
  id: string;
  type: 'score';
  instructions: string;
  min?: number;
  max?: number;
  levels?: number;
  criteria?: string[] | Record<string, string>;
}

export type DecisionQuestion =
  | DecisionNoulQuestion
  | DecisionChoiceQuestion
  | DecisionScoreQuestion;

export interface DecisionRequest {
  model: string;
  input: unknown;
  questions: DecisionQuestion[];
  metadata?: Record<string, unknown>;
  explicitCredentialId?: string;
}

export interface DecisionNoulAnswer {
  id: string;
  type: 'noul';
  answer: boolean;
  probability: number;
  confidence: number;
}

export interface DecisionChoiceAnswer {
  id: string;
  type: 'choice';
  answer: string;
  probabilities: Record<string, number>;
  confidence: number;
}

export interface DecisionScoreAnswer {
  id: string;
  type: 'score';
  answer: number;
  probabilities: Record<string, number>;
  confidence: number;
}

export type DecisionAnswer =
  | DecisionNoulAnswer
  | DecisionChoiceAnswer
  | DecisionScoreAnswer;

export interface DecisionUsage {
  input_tokens: number;
  output_tokens: 0;
  total_tokens: number;
}

export interface DecisionResponse {
  id: string;
  model: string;
  answers: DecisionAnswer[];
  usage: DecisionUsage;
}
