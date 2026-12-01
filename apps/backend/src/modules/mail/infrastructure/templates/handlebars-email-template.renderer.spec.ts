import * as fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { Template } from '../../domain/entities/template.entity';
import { TemplateRepository } from '../../domain/repositories/template.repository';
import { HandlebarsEmailTemplateRenderer } from './handlebars-email-template.renderer';

describe('Independent Handlebars/MJML renderer', () => {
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

  it('uses the real packaged welcome template and producer variable names', async () => {
    setSource();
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

  it('renders actual MJML with Handlebars escaping and CSS/SVG minification', async () => {
    setSource(
      '<mjml><mj-body><mj-section><mj-column><mj-text>{{value}}</mj-text><mj-raw><svg width="10" height="10"><rect width="10" height="10"/></svg></mj-raw></mj-column></mj-section></mj-body></mjml>',
    );
    const result = await renderer.render({ identifier: 'custom', variables: { value: '<b>Fixture</b>' } });
    expect(result.html.includes('<html')).toBe(true);
    expect(result.html.includes('&lt;b&gt;Fixture&lt;/b&gt;')).toBe(true);
    expect(result.html.includes('<svg')).toBe(true);
  });

  it('rejects MJML includes before any external file can be read', async () => {
    setSource('<mjml><mj-body><mj-include path="/untrusted/file.mjml" /></mj-body></mjml>');
    await expect(renderer.render({ identifier: 'custom', variables: {} })).rejects.toThrow('unsafe_template');
  });

  it.each(['.mjmlconfig', '.mjmlconfig.js'])(
    'rejects %s before the server library can load custom component code',
    async (filename) => {
      const directory = await fs.mkdtemp(join(tmpdir(), 'mail-renderer-test-'));
      const marker = join(directory, 'component-executed');
      try {
        await fs.writeFile(
          join(directory, 'component.cjs'),
          `require('node:fs').writeFileSync(${JSON.stringify(marker)},'executed');module.exports={};`,
        );
        await fs.writeFile(join(directory, filename), JSON.stringify({ packages: ['./component.cjs'] }));
        jest.spyOn(process, 'cwd').mockReturnValue(directory);
        setSource('<mjml><mj-body></mj-body></mjml>');
        await expect(renderer.render({ identifier: 'custom', variables: {} })).rejects.toThrow(
          'unsafe_mjml_configuration',
        );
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

  it('fails closed when checking an MJML config file is denied', async () => {
    setSource('<mjml><mj-body></mj-body></mjml>');
    jest.spyOn(fs, 'lstat').mockRejectedValue(Object.assign(new Error('opaque path'), { code: 'EACCES' }));
    await expect(renderer.render({ identifier: 'custom', variables: {} })).rejects.toThrow('unsafe_mjml_configuration');
  });
});
