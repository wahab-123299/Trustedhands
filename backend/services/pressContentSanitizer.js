const xss = require('xss');

const pressContentOptions = {
  whiteList: {
    p: [],
    h2: [],
    strong: [],
    ul: [],
    ol: [],
    li: [],
    blockquote: [],
    cite: []
  },
  stripIgnoreTag: true,
  stripIgnoreTagBody: ['script', 'style', 'iframe', 'object', 'embed'],
  css: false
};

const sanitizePressContent = (content) => {
  if (typeof content !== 'string') {
    throw new TypeError('Press article content must be a string');
  }

  return xss(content, pressContentOptions);
};

module.exports = {
  sanitizePressContent
};