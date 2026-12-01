import * as Handlebars from 'handlebars';

describe('Mail template dependency compatibility', () => {
  it('escapes user-controlled values in the string-template API used by mail delivery', () => {
    const render = Handlebars.compile('<p>{{name}}</p><a href="{{url}}">Open</a>');
    expect(render({ name: '<em>fixture</em>', url: 'https://example.test/?a=1&b=2' })).toBe(
      '<p>&lt;em&gt;fixture&lt;/em&gt;</p><a href="https://example.test/?a&#x3D;1&amp;b&#x3D;2">Open</a>',
    );
  });

  it('retains explicit conditionals and iteration used by stored templates', () => {
    const render = Handlebars.compile('{{#if enabled}}{{#each names}}[{{this}}]{{/each}}{{else}}disabled{{/if}}');
    expect(render({ enabled: true, names: ['alpha', 'beta'] })).toBe('[alpha][beta]');
    expect(render({ enabled: false, names: ['alpha'] })).toBe('disabled');
  });
});
