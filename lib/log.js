'use strict';

const { isNativeError } = require('node:util').types;

const { logText } = require('./utils.js');

const MAX_MESSAGE = 1000;
const MAX_CAUSES = 4;
const MAX_FRAMES = 50;
const FRAME = /^ {4}at .*$/gm;
const UNREADABLE = 'Error without a readable text';

// Another realm, such as a sandbox, has its own Error
const isError = (value) => value instanceof Error || isNativeError(value);

// Handlers put arguments of a client into their messages, and into fields
// of errors. Only what looks like a frame, behind the message, is on lines
// of its own, and only so many. A message that was changed later is not
// found in the stack, which then stays one line
const stackText = (error) => {
  const { message, stack } = error;
  if (typeof stack !== 'string') return logText(String(error), MAX_MESSAGE);
  const start = stack.indexOf(String(message));
  if (start === -1) return logText(stack, MAX_MESSAGE);
  const lineEnd = stack.indexOf('\n', start + String(message).length);
  const end = lineEnd === -1 ? stack.length : lineEnd;
  let text = logText(stack.slice(0, end), MAX_MESSAGE);
  let count = 0;
  for (const match of stack.slice(end).matchAll(FRAME)) {
    text += `\n${logText(match[0], MAX_MESSAGE)}`;
    if (++count === MAX_FRAMES) break;
  }
  return text;
};

const valueText = (value) => {
  const message = value?.message;
  const isText = typeof message === 'string' && message !== '';
  const text = isText ? message : String(value);
  return logText(text, MAX_MESSAGE);
};

// Text of a thrown or returned value with its causes, for the log. It is
// asked for where an error is handled, so it never throws one
const logError = (value) => {
  let error = value;
  let text = '';
  try {
    for (let i = 0; i <= MAX_CAUSES; i++) {
      if (!isError(error)) return text + valueText(error);
      text += stackText(error);
      error = error.cause;
      if (error === undefined) break;
      text += '\nCause: ';
    }
    return text;
  } catch {
    return text + UNREADABLE;
  }
};

module.exports = { logError };
