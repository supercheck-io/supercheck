import { Argument, Command } from 'commander'
import { logger } from '../utils/logger.js'

/** Each script asks the installed CLI on every Tab, so completions always match its version. */
const SCRIPTS = {
  bash: `# supercheck completion for bash
_supercheck() {
  local line
  COMPREPLY=()
  while IFS= read -r line; do
    [ -n "$line" ] && COMPREPLY+=("\${line%%$'\\t'*}")
  done < <(supercheck completion suggest -- "\${COMP_WORDS[@]:1:COMP_CWORD}" 2>/dev/null)
}
complete -o default -F _supercheck supercheck
`,
  zsh: `#compdef supercheck
# supercheck completion for zsh
_supercheck() {
  local line
  local -a items
  while IFS= read -r line; do
    [[ -n "$line" ]] && items+=("\${\${line%%$'\\t'*}//:/\\\\:}:\${line#*$'\\t'}")
  done < <(supercheck completion suggest -- "\${(@)words[2,CURRENT]}" 2>/dev/null)
  if (( \${#items} )); then _describe supercheck items; else _files; fi
}
# At the first prompt .zshrc has finished, so this works before, after or without compinit in it.
_supercheck_register() {
  add-zsh-hook -d precmd _supercheck_register
  (( \${+functions[compdef]} )) || { autoload -Uz compinit && compinit; }
  compdef _supercheck supercheck
}
if [ "\${funcstack[1]}" = "_supercheck" ]; then _supercheck "$@"; else autoload -Uz add-zsh-hook; add-zsh-hook precmd _supercheck_register; fi
`,
  fish: `# supercheck completion for fish
function __supercheck_complete
  set -l words (commandline -opc) (commandline -ct)
  set -l items (supercheck completion suggest -- $words[2..-1] 2>/dev/null)
  if test (count $items) -gt 0
    printf '%s\\n' $items
  else
    __fish_complete_path (commandline -ct)
  end
end
complete -c supercheck -f -a '(__supercheck_complete)'
`,
}

export interface Suggestion { value: string; description: string }

/**
 * What can follow the typed words. The last word is the one being completed and may be empty. An empty result means
 * the shell should offer files, as for an option that takes a path.
 */
export function suggest(program: Command, words: string[]): Suggestion[] {
  const current = words.at(-1) ?? ''
  const help = program.createHelp()
  let command = program
  let positional = 0
  let valueOf: ReturnType<typeof help.visibleOptions>[number] | undefined
  const inherited = [...help.visibleOptions(program)]
  for (const word of words.slice(0, -1)) {
    if (valueOf) { if (word !== '=') valueOf = undefined; continue }
    if (word.startsWith('-')) {
      if (word.includes('=')) continue
      const option = [...command.options, ...program.options].find((entry) => entry.long === word || entry.short === word)
      // An optional value may be left out, so the next word is not taken as one.
      if (option?.required) valueOf = option
      continue
    }
    // `help monitor` names a command, like `monitor` itself.
    if (word === 'help' && command === program && positional === 0) continue
    const next = command.commands.find((entry) => entry.name() === word || entry.aliases().includes(word))
    if (next && positional === 0) command = next
    else positional++
  }

  const first = (text: string) => text.split('\n')[0].trim()
  const matching = (items: Suggestion[]) => items.filter((item) => item.value.startsWith(current))
  if (valueOf) return matching((valueOf.argChoices ?? []).map((value) => ({ value, description: first(valueOf.description) })))
  const attached = /^(--[^=]+=)(.*)$/s.exec(current)
  if (attached) {
    const option = [...command.options, ...program.options].find((entry) => `${entry.long}=` === attached[1])
    return matching((option?.argChoices ?? []).map((value) => ({ value: attached[1] + value, description: first(option!.description) })))
  }
  if (current.startsWith('-')) {
    const options = command === program ? inherited : [...help.visibleOptions(command), ...inherited]
    const seen = new Set<string>()
    return matching(options.flatMap((option) => {
      const value = option.long ?? option.short
      if (!value || seen.has(value)) return []
      seen.add(value)
      return [{ value, description: first(option.description) }]
    }))
  }
  const choices = command.registeredArguments[positional]?.argChoices
  if (choices) return matching(choices.map((value) => ({ value, description: '' })))
  if (positional > 0) return []
  return matching(help.visibleCommands(command).map((entry) => ({ value: entry.name(), description: first(help.subcommandDescription(entry)) })))
}

const suggestCommand = new Command('suggest')
  .description('List completions for the typed words (used by the scripts)')
  .argument('[words...]')
  .action((words: string[]) => {
    const root = suggestCommand.parent!.parent!
    for (const { value, description } of suggest(root, words)) logger.output(`${value}\t${description}`)
  })

export const completionCommand = new Command('completion')
  .description('Print a shell script that completes commands and options with Tab')
  .addArgument(new Argument('<shell>', 'Your shell').choices(Object.keys(SCRIPTS)))
  .addHelpText('after', `
Turn it on:
  bash  echo 'eval "$(supercheck completion bash)"' >> ~/.bashrc
  zsh   echo 'eval "$(supercheck completion zsh)"' >> ~/.zshrc
  fish  mkdir -p ~/.config/fish/completions; supercheck completion fish > ~/.config/fish/completions/supercheck.fish`)
  .action((shell: keyof typeof SCRIPTS) => logger.output(SCRIPTS[shell].trimEnd()))
completionCommand.addCommand(suggestCommand, { hidden: true })
