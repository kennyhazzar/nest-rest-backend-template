import { Injectable } from '@nestjs/common';
import * as Handlebars from 'handlebars';
import { lstat, readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { join } from 'node:path';

import { isEmailTemplateIdentifier } from '../../application/email-message.validation';
import {
  EmailTemplateError,
  EmailTemplateRenderer,
  EmailTemplateRequest,
  RenderedEmailTemplate,
} from '../../application/ports/email-template-renderer';
import { TemplateRepository } from '../../domain/repositories/template.repository';

const FORBIDDEN_PROPERTIES = new Set(['__proto__', 'prototype', 'constructor', 'helperMissing', 'blockHelperMissing']);
const BLOCK_HELPERS = new Set(['if', 'unless', 'each', 'with']);

/** Copy data descriptors only: functions, getters, custom prototypes and SafeString are not template data. */
function templateData(input: unknown): Record<string, unknown> {
  let count = 0;
  const copy = (value: unknown, depth: number): unknown => {
    if (++count > 5000 || depth > 16) throw new EmailTemplateError('invalid_variables');
    if (value === null || typeof value === 'boolean' || typeof value === 'number') {
      if (typeof value === 'number' && !Number.isFinite(value)) throw new EmailTemplateError('invalid_variables');
      return value;
    }
    if (typeof value === 'string') {
      if (value.length > 256 * 1024) throw new EmailTemplateError('invalid_variables');
      return value;
    }
    if (!value || typeof value !== 'object') throw new EmailTemplateError('invalid_variables');
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || value.length > 5000)
        throw new EmailTemplateError('invalid_variables');
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const result: unknown[] = [];
      for (const key of Object.keys(descriptors)) {
        if (key !== 'length' && (!/^(0|[1-9][0-9]*)$/.test(key) || !('value' in descriptors[key])))
          throw new EmailTemplateError('invalid_variables');
      }
      for (let index = 0; index < value.length; index++) {
        const descriptor = descriptors[index];
        if (!descriptor || !('value' in descriptor)) throw new EmailTemplateError('invalid_variables');
        result.push(copy(descriptor.value, depth + 1));
      }
      return result;
    }
    if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
      throw new EmailTemplateError('invalid_variables');
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, descriptor] of Object.entries(Object.getOwnPropertyDescriptors(value))) {
      if (FORBIDDEN_PROPERTIES.has(key) || !('value' in descriptor)) throw new EmailTemplateError('invalid_variables');
      result[key] = copy(descriptor.value, depth + 1);
    }
    return result;
  };
  const result = copy(input, 0);
  if (!result || typeof result !== 'object' || Array.isArray(result)) throw new EmailTemplateError('invalid_variables');
  return result as Record<string, unknown>;
}

function inspectTemplate(node: unknown): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    node.forEach(inspectTemplate);
    return;
  }
  const value = node as Record<string, unknown>;
  if (
    ['PartialStatement', 'PartialBlockStatement', 'Decorator', 'DecoratorBlock', 'SubExpression'].includes(
      String(value.type),
    )
  )
    throw new EmailTemplateError('unsafe_template');
  if (value.type === 'PathExpression') {
    const parts = value.parts;
    if (
      Array.isArray(parts) &&
      parts.some(
        (part: unknown) =>
          typeof part !== 'string' || FORBIDDEN_PROPERTIES.has(part) || part === 'log' || part === 'lookup',
      )
    )
      throw new EmailTemplateError('unsafe_template');
  }
  if (value.type === 'MustacheStatement' && value.escaped !== true) throw new EmailTemplateError('unsafe_template');
  if (value.type === 'BlockStatement') {
    const path = value.path as { original?: unknown } | undefined;
    if (!BLOCK_HELPERS.has(String(path?.original))) throw new EmailTemplateError('unsafe_template');
  }
  for (const [key, child] of Object.entries(value)) if (key !== 'loc') inspectTemplate(child);
}

/** MJML 5.4.1 reads CWD/.mjmlconfig at module import; options alone cannot turn that off. */
async function assertNoMjmlConfiguration(): Promise<void> {
  for (const name of ['.mjmlconfig', '.mjmlconfig.js']) {
    try {
      await lstat(join(process.cwd(), name));
    } catch (error) {
      if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') continue;
      throw new EmailTemplateError('unsafe_mjml_configuration');
    }
    throw new EmailTemplateError('unsafe_mjml_configuration');
  }
}

@Injectable()
export class HandlebarsEmailTemplateRenderer extends EmailTemplateRenderer {
  private readonly handlebars = Handlebars.create();

  constructor(private readonly templates: TemplateRepository) {
    super();
    this.handlebars.unregisterHelper('log');
    this.handlebars.unregisterHelper('lookup');
  }

  async render<Identifier extends string>(request: EmailTemplateRequest<Identifier>): Promise<RenderedEmailTemplate> {
    if (!isEmailTemplateIdentifier(request.identifier)) throw new EmailTemplateError('invalid_identifier');
    const template = await this.templates.findByName(request.identifier);
    if (!template) throw new EmailTemplateError('template_not_found');
    if (!template.isActive) throw new EmailTemplateError('template_inactive');
    let source = template.content;
    if (!source) {
      try {
        source = await readFile(join(__dirname, '../../../../options/templates', `${request.identifier}.hbs`), 'utf8');
      } catch {
        throw new EmailTemplateError('template_file_not_found');
      }
    }
    if (source.length > 256 * 1024) throw new EmailTemplateError('unsafe_template');
    try {
      const variables = templateData(request.variables);
      inspectTemplate(this.handlebars.parse(source));
      let html = this.handlebars.compile(source, {
        strict: true,
        knownHelpersOnly: true,
        knownHelpers: { log: false, lookup: false },
      })(variables, {
        allowProtoMethodsByDefault: false,
        allowProtoPropertiesByDefault: false,
        allowCallsToHelperMissing: false,
      });
      if (/^\s*<mjml(?:\s|>)/i.test(html)) {
        if (/<mj-include\b/i.test(html)) throw new EmailTemplateError('unsafe_template');
        // Check before lazy require: the server renderer otherwise loads CWD custom component code.
        // Trusted server filesystem writers can change application code too; they are outside this boundary.
        await assertNoMjmlConfiguration();
        const mjml = createRequire(__filename)('mjml') as typeof import('mjml');
        const result = await mjml(html, {
          ignoreIncludes: true,
          useMjmlConfigOptions: false,
          validationLevel: 'strict',
          minify: true,
        });
        if (result.errors.length) throw new EmailTemplateError('render_failed');
        html = result.html;
      }
      if (Buffer.byteLength(html) > 1024 * 1024) throw new EmailTemplateError('render_failed');
      return { html, subject: template.subject };
    } catch (error) {
      if (error instanceof EmailTemplateError) throw error;
      // Handlebars/MJML errors can contain source and variable values.
      throw new EmailTemplateError('render_failed');
    }
  }
}
