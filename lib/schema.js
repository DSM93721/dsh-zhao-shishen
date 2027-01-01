// Input schemas for the stateless `zhao_check` calculator. Values are
// intentionally small and bounded; semantic calculators live in check.js and
// the retained Taihe verification ops.

const range = {
  type: 'object',
  properties: {
    lo: { type: 'number', minimum: 0, maximum: 1 },
    hi: { type: 'number', minimum: 0, maximum: 1 },
  },
  required: ['lo', 'hi'],
  additionalProperties: false,
};

const object = (properties, required, additionalProperties = false) => ({
  type: 'object',
  properties,
  required,
  additionalProperties,
});

const likelihoodPair = object(
  {
    ifTrue: range,
    ifFalse: range,
  },
  ['ifTrue', 'ifFalse'],
);

export const CHECK_SCHEMAS = {
  'bayes:update': object(
    {
      prior: range,
      likelihood: likelihoodPair,
    },
    ['prior', 'likelihood'],
  ),
  'calibration:score': object(
    {
      forecasts: {
        type: 'array',
        minItems: 1,
        maxItems: 200,
        items: object(
          {
            probability: { type: 'number', minimum: 0, maximum: 1 },
            outcome: { type: 'boolean' },
          },
          ['probability', 'outcome'],
        ),
      },
    },
    ['forecasts'],
  ),
};

export const CHECK_OPS = Object.keys(CHECK_SCHEMAS);
