import { useState } from 'react';
import { Blocks, BookOpen, Code2, FileCheck2, FlaskConical, GitBranch } from 'lucide-react';
import type { Skill } from '../../../shared/ipc';
import { Button, EmptyState, SearchField } from '../../shared/ui/ui';
import { DisclosureSection } from '../../shared/ui/patterns';
import { GithubSkillsImport } from './github-skills';

const categories = [
  { pattern: /test|qa|qualidade/i, Icon: FlaskConical },
  { pattern: /spec|review|revis/i, Icon: FileCheck2 },
  { pattern: /doc|writing|escrita/i, Icon: BookOpen },
  { pattern: /git|workflow/i, Icon: GitBranch },
  { pattern: /code|código|dev/i, Icon: Code2 },
];

const scopeLabels: Record<string, string> = { 'built-in': 'Padrão do app', global: 'Global / GitHub', project: 'Projeto atual' };

function scopeLabel(scope: string) { return Object.hasOwn(scopeLabels, scope) ? scopeLabels[scope] : scope; }

function normalize(value: string) {
  return value.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLocaleLowerCase('pt-BR');
}

export function SkillCard({ skill, busy, useSkill }: { skill: Skill; busy: boolean; useSkill(skill: Skill): void }) {
  const Icon = categories.find(item => item.pattern.test(skill.category ?? ''))?.Icon ?? Blocks;
  return <article className="panel skill">
    <div className="skill-top"><div className="icon-box"><Icon size={18} aria-hidden="true"/></div><span className="badge" title={skill.scope}>{scopeLabel(skill.scope)}</span></div>
    <h3>{skill.name}</h3>
    <p>{skill.description || 'Skill local disponível neste workspace.'}</p>
    <div className="skill-meta">{skill.category} <span>·</span> {skill.repository ?? skill.id}</div>
    <div className="skill-card-footer">
      {skill.usable ? <Button className="skill-apply" disabled={busy} onClick={() => useSkill(skill)}>Usar em uma sessão</Button>
        : <p className="skill-unavailable">Sem instruções para sessão</p>}
    </div>
  </article>;
}

export function SkillsLibrary({ skills, busy, useSkill, onImport }: {
  skills: Skill[]; busy: boolean; useSkill(skill: Skill): void;
  onImport: Parameters<typeof GithubSkillsImport>[0]['onImport'];
}) {
  const [query, setQuery] = useState('');
  const terms = normalize(query).trim().split(/\s+/).filter(Boolean);
  const visible = skills.filter(skill => {
    const haystack = normalize([skill.name, skill.scope, scopeLabel(skill.scope), skill.category, skill.description, skill.repository].join(' '));
    return terms.every(term => haystack.includes(term));
  });
  return <section className="skills-library" aria-label="Catálogo de skills">
    {skills.length > 0 && <div className="skills-library-tools">
      <SearchField label="Buscar skills" placeholder="Buscar por nome, escopo ou categoria…" value={query} onChange={setQuery}/>
      <p role="status">{visible.length} de {skills.length} skills</p>
    </div>}
    <DisclosureSection className="skills-import" summary="Importar skills do GitHub" open={!skills.length || undefined}>
      <GithubSkillsImport disabled={busy} onImport={onImport}/>
    </DisclosureSection>
    {visible.length ? <div className="cards">{visible.map(skill =>
      <SkillCard key={`${skill.scope}:${skill.id}`} skill={skill} busy={busy} useSkill={useSkill}/>)}</div>
      : skills.length ? <EmptyState title="Nenhuma skill encontrada" action={<Button onClick={() => setQuery('')}>Limpar busca</Button>}>
        Tente outro nome, escopo ou categoria.
      </EmptyState> : <EmptyState title="Nenhuma skill disponível">Importe skills do GitHub para usá-las na próxima sessão.</EmptyState>}
  </section>;
}
