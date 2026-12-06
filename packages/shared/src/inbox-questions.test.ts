import { describe, expect, it } from 'vitest';
import { multipleQuestions, multipleQuestionsMessage } from './inbox-questions.js';

describe('multipleQuestions (VM-927)', () => {
  it('finds Q1/Q2 markers in the context', () => {
    expect(
      multipleQuestions({
        title: 'AI integrations: five open points',
        context: 'Q1: Gemini auth — API key or OAuth?\nQ2: Ollama host?\nQ3) Trials with capped keys?',
      }),
    ).toEqual(['Q1', 'Q2', 'Q3']);
    expect(multipleQuestions({ title: 'Rights', context: '**Q1.** presets\n\n**Q2.** audit' })).toEqual(['Q1', 'Q2']);
    expect(multipleQuestions({ title: 'Rights', context: '## Question 1\nx\n## Question 2\ny' })).toEqual(['Q1', 'Q2']);
  });

  it('finds numbered questions in the context and the title', () => {
    expect(
      multipleQuestions({
        title: 'Run rights',
        context: 'Open points:\n1. Should presets be global?\n2) Who may grant "everything"?\n',
      }),
    ).toEqual(['1.', '2.']);
    expect(multipleQuestions({ title: '1) Gemini auth? 2) Ollama host?' })).toEqual(['1.', '2.']);
  });

  it('finds options of several questions', () => {
    expect(
      multipleQuestions({
        title: 'Integrations',
        options: [
          { key: 'q1a', label: 'API key' },
          { key: 'q2-local', label: 'Local Ollama' },
        ],
      }),
    ).toEqual(['Q1', 'Q2']);
  });

  it('lets single questions pass', () => {
    expect(multipleQuestions({ title: 'Gemini: API key or OAuth?', context: 'We need one for VM-861.' })).toEqual([]);
    expect(multipleQuestions({ title: 'Q3: trials with capped test keys?', context: 'Q3 of the VM-823 set.' })).toEqual(
      [],
    );
    // Numbered steps or facts without question marks, and a single numbered question.
    expect(
      multipleQuestions({
        title: 'Which preset is the default?',
        context: '1. Presets exist per role.\n2. The owner edits them.\n3. Which one ships as the default?',
        options: [
          { key: 'a', label: 'Minimal' },
          { key: 'b', label: 'Everything' },
        ],
      }),
    ).toEqual([]);
    // A quarter or a version is not a question marker.
    expect(multipleQuestions({ title: 'Ship in Q1 2027 or Q2 2027?' })).toEqual([]);
  });

  it('tells the agent to split and group', () => {
    const msg = multipleQuestionsMessage(['Q1', 'Q2']);
    expect(msg).toContain('2 questions (Q1, Q2)');
    expect(msg).toContain('one question/decision item per question');
    expect(msg).toContain('--group');
  });
});
