import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Template } from '../../domain/entities/template.entity';
import { TemplateRepository } from '../../domain/repositories/template.repository';
import { HandlebarsEmailTemplateRenderer, prepareEmailTemplate } from './handlebars-email-template.renderer';

describe('Independent HTML and Handlebars renderer', () => {
  const findByName = jest.fn<Promise<Template | null>, [string]>();
  let renderer: HandlebarsEmailTemplateRenderer;
  const setSource = (source?: string, active = true) => {
    findByName.mockResolvedValue(
      new Template('controlled', 'custom', 'Fallback subject', source, active, new Date(), new Date()),
    );
  };

  beforeEach(() => {
    findByName.mockReset();
    renderer = new HandlebarsEmailTemplateRenderer({ findByName } as unknown as TemplateRepository);
  });
  afterEach(() => jest.restoreAllMocks());

  it('renders stored HTML with escaping, conditionals and each loops without transport I/O', async () => {
    setSource('<p>{{name}}</p>{{#if enabled}}{{#each names}}[{{this}}]{{/each}}{{else}}disabled{{/if}}');
    const result = await renderer.render({
      identifier: 'custom',
      variables: { name: '<img src=x onerror=alert(1)>', enabled: true, names: ['A', 'B'] },
    });
    expect(result.html).toBe('<p>&lt;img src&#x3D;x onerror&#x3D;alert(1)&gt;</p>[A][B]');
    expect(result.subject).toBe('Fallback subject');
  });

  it.each([undefined, ''])('uses the packaged welcome template for absent or empty content', async (content) => {
    setSource(content);
    const result = await renderer.render({
      identifier: 'welcome',
      variables: { userName: '<em>User</em>', appName: 'Fixture', loginUrl: 'https://example.test/login', year: 2026 },
    });
    expect(result.html.includes('&lt;em&gt;User&lt;/em&gt;')).toBe(true);
    expect(result.html.includes('https://example.test/login')).toBe(true);
  });

  it.each(['content', 'message'] as const)('supports the existing notification %s context', async (field) => {
    setSource();
    const result = await renderer.render({
      identifier: 'notification',
      variables: { title: 'Title', [field]: 'Body' },
    });
    expect(result.html.includes('Body')).toBe(true);
  });

  it('renders missing reset/magic-link fallbacks using the unchanged producer contexts', async () => {
    setSource();
    const reset = await renderer.render({
      identifier: 'reset-password',
      variables: { resetUrl: 'https://example.test/reset', expiryMinutes: 60 },
    });
    const login = await renderer.render({
      identifier: 'magic-link-login',
      variables: { loginUrl: 'https://example.test/login', expiryMinutes: 10 },
    });
    expect(reset.html.includes('60 minutes')).toBe(true);
    expect(login.html.includes('10 minutes')).toBe(true);
  });

  it('rejects invalid identifiers before repository/filesystem lookup', async () => {
    await expect(renderer.render({ identifier: '../welcome', variables: {} })).rejects.toThrow(
      'email.template.invalid_identifier',
    );
    expect(findByName).not.toHaveBeenCalled();
  });

  it('fails closed for missing/inactive records and unused enums without fallback files', async () => {
    findByName.mockResolvedValue(null);
    await expect(renderer.render({ identifier: 'custom', variables: {} })).rejects.toThrow('template_not_found');
    setSource('<p>Body</p>', false);
    await expect(renderer.render({ identifier: 'custom', variables: {} })).rejects.toThrow('template_inactive');
    setSource();
    await expect(renderer.render({ identifier: 'oauth-first-login', variables: {} })).rejects.toThrow(
      'template_file_not_found',
    );
  });

  it('checks helper compatibility without demanding a context for custom templates', async () => {
    await expect(prepareEmailTemplate('contact-form', '{{unknownHelper value}}', true)).rejects.toThrow(
      'render_failed',
    );
    await expect(prepareEmailTemplate('contact-form', '{{value}}', true)).resolves.toBeInstanceOf(Function);
  });

  it('rejects missing variables without echoing the template or context', async () => {
    setSource('<p>{{missing}}</p>');
    await expect(
      renderer.render({ identifier: 'custom', variables: { secret: 'controlled-sensitive-value' } }),
    ).rejects.toThrow(/^email\.template\.render_failed$/);
  });

  it.each([
    '{{{value}}}',
    '{{log value}}',
    '{{lookup value "constructor"}}',
    '{{> external}}',
    '{{value.constructor}}',
    '{{#unknown value}}bad{{/unknown}}',
  ])('rejects unsafe template features', async (source) => {
    setSource(source);
    const log = jest.spyOn(console, 'log').mockImplementation(() => undefined);
    await expect(
      renderer.render({ identifier: 'custom', variables: { value: 'controlled-sensitive-value' } }),
    ).rejects.toThrow(/^email\.template\.unsafe_template$/);
    expect(log).not.toHaveBeenCalled();
  });

  it('does not execute object/array getters, custom array methods or functions from variables', async () => {
    setSource('<p>{{value}}</p>');
    const getter = jest.fn(() => 'controlled-sensitive-value');
    const object = Object.defineProperty({}, 'value', { enumerable: true, get: getter });
    const array = Object.defineProperty(['placeholder'], '0', { enumerable: true, get: getter });
    const customMap = Object.assign(['value'], { map: getter });
    for (const variables of [object, { value: array }, { value: customMap }, { value: getter }]) {
      await expect(renderer.render({ identifier: 'custom', variables })).rejects.toThrow('invalid_variables');
    }
    expect(getter).not.toHaveBeenCalled();
  });

  it('rejects prototype objects and oversized/deep data', async () => {
    setSource('<p>{{value}}</p>');
    const inherited = Object.create({ value: 'inherited' }) as Record<string, unknown>;
    await expect(renderer.render({ identifier: 'custom', variables: inherited })).rejects.toThrow('invalid_variables');
    await expect(
      renderer.render({ identifier: 'custom', variables: { value: 'x'.repeat(256 * 1024 + 1) } }),
    ).rejects.toThrow('invalid_variables');
  });

  it.each([
    '  \n  ',
    '<html><style>.mj-text { color: red; }</style>MJML &lt;mjml&gt; <svg></svg></html>',
    '<mjmlExample>text</mjmlExample>',
  ])('keeps literal HTML and whitespace overrides unchanged', async (source) => {
    setSource(source);
    expect(await renderer.render({ identifier: 'custom', variables: {} })).toEqual({
      html: source,
      subject: 'Fallback subject',
    });
  });

  it.each([
    '\uFEFF  <MjMl lang="en">',
    '<!doctype html><!-- prefix --><html><mjml/></html>',
    '<!-- <mj-text> -->',
    '< / MJML\n>',
    '<mj-include path="file.mjml"/>',
    '<mj-column',
    '<mjml',
    '</mj-section>',
    '{{#if omit}}<mjml>{{/if}}',
    '<{{tag}}>',
  ])('rejects obsolete markup before or after substitution without fallback', async (source) => {
    setSource(source);
    const read = jest.spyOn(fs, 'readFile');
    await expect(
      renderer.render<string>({ identifier: 'welcome', variables: { omit: false, tag: 'mjml' } }),
    ).rejects.toThrow(/^email\.template\.unsupported_template_format$/);
    expect(read).not.toHaveBeenCalled();
  });

  it('keeps escaped tag data and rejects output exceeding one MiB of UTF-8', async () => {
    setSource('{{value}}');
    const result = await renderer.render({ identifier: 'custom', variables: { value: '<mjml>' } });
    expect(result.html).toBe('&lt;mjml&gt;');
    setSource('{{value}}{{value}}.');
    await expect(
      renderer.render({ identifier: 'custom', variables: { value: 'Я'.repeat(256 * 1024) } }),
    ).rejects.toThrow('render_failed');
    setSource('x'.repeat(256 * 1024 + 1));
    await expect(renderer.render({ identifier: 'custom', variables: {} })).rejects.toThrow('unsafe_template');
  });

  it.each(['.mjmlconfig', '.mjmlconfig.js'])(
    'never reads or executes %s in the working directory',
    async (filename) => {
      const directory = await fs.mkdtemp(join(tmpdir(), 'mail-renderer-test-'));
      const marker = join(directory, 'component-executed');
      try {
        await fs.writeFile(
          join(directory, 'component.cjs'),
          `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed');module.exports={};`,
        );
        await fs.writeFile(
          join(directory, filename),
          filename.endsWith('.js')
            ? "require('./component.cjs');module.exports={};"
            : JSON.stringify({ packages: ['./component.cjs'] }),
        );
        jest.spyOn(process, 'cwd').mockReturnValue(directory);
        const stat = jest.spyOn(fs, 'lstat');
        const read = jest.spyOn(fs, 'readFile');
        setSource('<p>HTML</p>');
        expect((await renderer.render({ identifier: 'custom', variables: {} })).html).toBe('<p>HTML</p>');
        setSource('<mjml><mj-body></mj-body></mjml>');
        await expect(renderer.render({ identifier: 'custom', variables: {} })).rejects.toThrow(
          'unsupported_template_format',
        );
        expect(stat).not.toHaveBeenCalled();
        expect(read).not.toHaveBeenCalled();
        const exists = await fs.stat(marker).then(
          () => true,
          () => false,
        );
        expect(exists).toBe(false);
      } finally {
        jest.restoreAllMocks();
        if (relative(tmpdir(), directory).startsWith('mail-renderer-test-'))
          await fs.rm(directory, { recursive: true });
      }
    },
  );
});
