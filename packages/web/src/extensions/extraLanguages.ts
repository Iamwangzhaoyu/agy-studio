import { StreamLanguage, type StringStream } from '@codemirror/language';
import type { Extension } from '@codemirror/state';

interface ClikeConfig {
  keywords: Set<string>;
  types: Set<string>;
  atoms: Set<string>;
  hashComment?: boolean;
  slashComment?: boolean;
  doubleDashComment?: boolean;
  backtickString?: boolean;
  annotationPrefix?: string;
}

function makeWordSet(words: string): Set<string> {
  return new Set(words.split(/\s+/).filter(Boolean));
}

function createClikeLanguage(cfg: ClikeConfig): Extension {
  interface State {
    inBlockComment: boolean;
    inBacktick: boolean;
  }
  return StreamLanguage.define<State>({
    startState: () => ({ inBlockComment: false, inBacktick: false }),
    token(stream: StringStream, state: State): string | null {
      if (state.inBlockComment) {
        if (stream.skipTo('*/')) {
          stream.eat('*');
          stream.eat('/');
          state.inBlockComment = false;
        } else {
          stream.skipToEnd();
        }
        return 'comment';
      }
      if (state.inBacktick) {
        while (!stream.eol()) {
          if (stream.next() === '`') {
            state.inBacktick = false;
            break;
          }
        }
        return 'string';
      }
      if (stream.eatSpace()) return null;

      if (cfg.slashComment !== false) {
        if (stream.match('//')) {
          stream.skipToEnd();
          return 'comment';
        }
        if (stream.match('/*')) {
          state.inBlockComment = true;
          return 'comment';
        }
      }
      if (cfg.hashComment && stream.peek() === '#') {
        stream.skipToEnd();
        return 'comment';
      }
      if (cfg.doubleDashComment && stream.match('--')) {
        stream.skipToEnd();
        return 'comment';
      }
      if (cfg.annotationPrefix && stream.peek() === cfg.annotationPrefix) {
        stream.next();
        stream.eatWhile(/[\w.$]/);
        return 'meta';
      }

      const ch = stream.peek();
      if (ch === '"' || ch === "'") {
        const quote = stream.next();
        let escaped = false;
        while (!stream.eol()) {
          const c = stream.next();
          if (escaped) {
            escaped = false;
          } else if (c === '\\') {
            escaped = true;
          } else if (c === quote) {
            break;
          }
        }
        return 'string';
      }
      if (cfg.backtickString && ch === '`') {
        stream.next();
        state.inBacktick = true;
        return 'string';
      }

      if (stream.match(/^0[xX][0-9a-fA-F_]+/) || stream.match(/^0[bB][01_]+/) || stream.match(/^\d[\d_]*(\.[\d_]+)?([eE][+-]?\d+)?[fFdDlLuUi]*\b/)) {
        return 'number';
      }

      if (stream.match(/^[A-Za-z_$][\w$]*/)) {
        const w = stream.current();
        if (cfg.keywords.has(w)) return 'keyword';
        if (cfg.types.has(w)) return 'typeName';
        if (cfg.atoms.has(w)) return 'atom';
        if (stream.peek() === '(') return 'variableName.function';
        if (/^[A-Z][A-Za-z0-9_]*$/.test(w)) return 'typeName';
        return 'variableName';
      }

      if (stream.match(/^[+\-*/%=&|<>!^~?:]+/)) return 'operator';
      stream.next();
      return null;
    },
  });
}

const shellLang = StreamLanguage.define({
  token(stream: StringStream): string | null {
    if (stream.eatSpace()) return null;
    if (stream.peek() === '#') {
      stream.skipToEnd();
      return 'comment';
    }
    const ch = stream.peek();
    if (ch === '"' || ch === "'") {
      const q = stream.next();
      let esc = false;
      while (!stream.eol()) {
        const c = stream.next();
        if (q === '"' && esc) { esc = false; continue; }
        if (q === '"' && c === '\\') { esc = true; continue; }
        if (c === q) break;
      }
      return 'string';
    }
    if (stream.match(/^\$\{[^}]+\}/) || stream.match(/^\$[A-Za-z_0-9@*#?$!-]+/)) {
      return 'variableName.special';
    }
    if (stream.sol() && stream.match(/^[A-Za-z_][\w-]*(?==)/)) {
      return 'propertyName';
    }
    if (stream.match(/^--?[A-Za-z0-9_-]+/)) return 'attributeName';
    if (stream.match(/^\d+(\.\d+)?\b/)) return 'number';
    if (stream.match(/^[A-Za-z_][\w-]*/)) {
      const w = stream.current();
      if (SHELL_KEYWORDS.has(w)) return 'keyword';
      if (SHELL_BUILTINS.has(w)) return 'typeName';
      if (w === 'true' || w === 'false') return 'atom';
      return 'variableName';
    }
    if (stream.match(/^[|&;<>()=]+/)) return 'operator';
    stream.next();
    return null;
  },
});

const SHELL_KEYWORDS = makeWordSet(
  'if then else elif fi for while until do done case esac in function select time coproc return exit break continue export local readonly declare typeset unset trap shift source eval exec',
);
const SHELL_BUILTINS = makeWordSet(
  'echo printf read cd pwd ls cp mv rm mkdir rmdir cat head tail grep sed awk find xargs curl wget git npm npx node python python3 pip docker kubectl chmod chown sudo test',
);

const dockerfileLang = StreamLanguage.define({
  token(stream: StringStream): string | null {
    if (stream.eatSpace()) return null;
    if (stream.peek() === '#') {
      stream.skipToEnd();
      return 'comment';
    }
    if (stream.sol() && stream.match(/^[A-Za-z]+/)) {
      const w = stream.current().toUpperCase();
      if (DOCKER_KEYWORDS.has(w)) return 'keyword';
      return 'variableName';
    }
    if (stream.peek() === '"' || stream.peek() === "'") {
      const q = stream.next();
      let esc = false;
      while (!stream.eol()) {
        const c = stream.next();
        if (esc) { esc = false; continue; }
        if (c === '\\') { esc = true; continue; }
        if (c === q) break;
      }
      return 'string';
    }
    if (stream.match(/^\$\{[^}]+\}/) || stream.match(/^\$[A-Za-z_]\w*/)) return 'variableName.special';
    if (stream.match(/^--[a-zA-Z0-9_-]+=?/)) return 'attributeName';
    if (stream.match(/^\bAS\b/i)) return 'keyword';
    stream.next();
    return null;
  },
});

const DOCKER_KEYWORDS = makeWordSet(
  'FROM RUN CMD LABEL MAINTAINER EXPOSE ENV ADD COPY ENTRYPOINT VOLUME USER WORKDIR ARG ONBUILD STOPSIGNAL HEALTHCHECK SHELL',
);

const iniTomlLang = StreamLanguage.define({
  token(stream: StringStream): string | null {
    if (stream.eatSpace()) return null;
    if (stream.peek() === '#' || stream.peek() === ';') {
      stream.skipToEnd();
      return 'comment';
    }
    if (stream.sol() && stream.match(/^\[\[?[^\]]+\]\]?/)) {
      return 'heading';
    }
    if (stream.sol() && stream.match(/^[A-Za-z0-9_.-]+(?=\s*[=:])/)) {
      return 'propertyName';
    }
    if (stream.peek() === '"' || stream.peek() === "'") {
      const q = stream.next();
      let esc = false;
      while (!stream.eol()) {
        const c = stream.next();
        if (esc) { esc = false; continue; }
        if (c === '\\') { esc = true; continue; }
        if (c === q) break;
      }
      return 'string';
    }
    if (stream.match(/^\b(true|false|null|yes|no|on|off)\b/i)) return 'atom';
    if (stream.match(/^[+-]?\d+(\.\d+)?\b/)) return 'number';
    if (stream.match(/^[=:,\[\]{}]/)) return 'operator';
    stream.next();
    return null;
  },
});

const makefileLang = StreamLanguage.define({
  token(stream: StringStream): string | null {
    if (stream.eatSpace()) return null;
    if (stream.peek() === '#') {
      stream.skipToEnd();
      return 'comment';
    }
    if (stream.sol() && stream.match(/^[A-Za-z0-9_./-]+(?=\s*:)/)) {
      return 'heading';
    }
    if (stream.sol() && stream.match(/^[A-Za-z0-9_.-]+(?=\s*[:+?]?=)/)) {
      return 'propertyName';
    }
    if (stream.match(/^\$\([^)]+\)/) || stream.match(/^\$\{[^}]+\}/) || stream.match(/^\$[@<^?*]/)) {
      return 'variableName.special';
    }
    if (stream.match(/^\b(ifeq|ifneq|ifdef|ifndef|else|endif|include|define|endef|export|override|\.PHONY)\b/)) {
      return 'keyword';
    }
    if (stream.peek() === '"' || stream.peek() === "'") {
      const q = stream.next();
      while (!stream.eol() && stream.next() !== q) {}
      return 'string';
    }
    stream.next();
    return null;
  },
});

const diffLang = StreamLanguage.define({
  token(stream: StringStream): string | null {
    if (stream.sol()) {
      if (stream.match(/^(\+\+\+|---|diff --git|index )/)) {
        stream.skipToEnd();
        return 'meta';
      }
      if (stream.match(/^@@[^@]+@@/)) {
        stream.skipToEnd();
        return 'heading';
      }
      if (stream.peek() === '+') {
        stream.skipToEnd();
        return 'inserted';
      }
      if (stream.peek() === '-') {
        stream.skipToEnd();
        return 'deleted';
      }
    }
    stream.skipToEnd();
    return null;
  },
});

const nginxLang = StreamLanguage.define({
  token(stream: StringStream): string | null {
    if (stream.eatSpace()) return null;
    if (stream.peek() === '#') {
      stream.skipToEnd();
      return 'comment';
    }
    if (stream.peek() === '"' || stream.peek() === "'") {
      const q = stream.next();
      while (!stream.eol() && stream.next() !== q) {}
      return 'string';
    }
    if (stream.match(/^\$[A-Za-z_]\w*/)) return 'variableName.special';
    if (stream.match(/^\b(http|server|location|upstream|events|stream|map|geo|if|set|return|rewrite|proxy_pass|proxy_set_header|listen|server_name|root|index|include|ssl_certificate|worker_processes|gzip|error_log|access_log|try_files|add_header)\b/)) {
      return 'keyword';
    }
    if (stream.match(/^\b(on|off|default|permanent|redirect|break|last)\b/)) return 'atom';
    if (stream.match(/^\d+[kKmMgGsShHdD]?\b/)) return 'number';
    if (stream.match(/^[{}();~=*]/)) return 'operator';
    stream.next();
    return null;
  },
});

const EXTRA_LANG_CACHE = new Map<string, Extension>();

function getOrCreate(key: string, factory: () => Extension): Extension {
  let ext = EXTRA_LANG_CACHE.get(key);
  if (!ext) {
    ext = factory();
    EXTRA_LANG_CACHE.set(key, ext);
  }
  return ext;
}

export function getExtraLanguageExtension(language: string): Extension[] {
  switch (language) {
    case 'go':
      return [
        getOrCreate('go', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'break case chan const continue default defer else fallthrough for func go goto if import interface map package range return select struct switch type var',
            ),
            types: makeWordSet(
              'bool byte complex64 complex128 error float32 float64 int int8 int16 int32 int64 rune string uint uint8 uint16 uint32 uint64 uintptr any comparable',
            ),
            atoms: makeWordSet('true false nil iota'),
            backtickString: true,
          }),
        ),
      ];
    case 'rust':
      return [
        getOrCreate('rust', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'as async await break const continue crate dyn else enum extern fn for if impl in let loop match mod move mut pub ref return self Self static struct super trait type union unsafe use where while',
            ),
            types: makeWordSet(
              'bool char f32 f64 i8 i16 i32 i64 i128 isize str u8 u16 u32 u64 u128 usize String Vec Option Result Box Arc Rc HashMap HashSet',
            ),
            atoms: makeWordSet('true false Some None Ok Err'),
            annotationPrefix: '#',
          }),
        ),
      ];
    case 'java':
      return [
        getOrCreate('java', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'abstract assert break case catch class const continue default do else enum extends final finally for goto if implements import instanceof interface native new package private protected public record return sealed static strictfp super switch synchronized this throw throws transient try var volatile while yield',
            ),
            types: makeWordSet(
              'boolean byte char double float int long short void String Object Integer Long Double Boolean List Map Set Optional Stream',
            ),
            atoms: makeWordSet('true false null'),
            annotationPrefix: '@',
          }),
        ),
      ];
    case 'c':
    case 'cpp':
      return [
        getOrCreate('cpp', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'alignas alignof auto break case catch class concept const consteval constexpr constinit continue co_await co_return co_yield decltype default delete do else enum explicit export extern for friend goto if inline mutable namespace new noexcept operator private protected public register requires return sizeof static static_assert struct switch template this throw try typedef typeid typename union unsigned using virtual volatile while',
            ),
            types: makeWordSet(
              'bool char char8_t char16_t char32_t double float int long short signed void wchar_t size_t int8_t int16_t int32_t int64_t uint8_t uint16_t uint32_t uint64_t string vector map unordered_map unique_ptr shared_ptr',
            ),
            atoms: makeWordSet('true false nullptr NULL'),
            annotationPrefix: '#',
          }),
        ),
      ];
    case 'csharp':
      return [
        getOrCreate('csharp', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'abstract as async await base break case catch checked class const continue default delegate do else enum event explicit extern finally fixed for foreach goto if implicit in interface internal is lock namespace new operator out override params private protected public readonly record ref return sealed sizeof stackalloc static struct switch this throw try typeof unchecked unsafe using var virtual volatile while yield',
            ),
            types: makeWordSet(
              'bool byte char decimal double float int long nint nuint object sbyte short string uint ulong ushort void Task List Dictionary IEnumerable',
            ),
            atoms: makeWordSet('true false null'),
          }),
        ),
      ];
    case 'kotlin':
      return [
        getOrCreate('kotlin', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'as break class companion const constructor continue data do else enum fun for if in interface internal is lateinit object open override package private protected public return sealed super suspend this throw try typealias val var when while',
            ),
            types: makeWordSet('Any Boolean Byte Char Double Float Int Long Nothing Short String Unit List Map Set Flow'),
            atoms: makeWordSet('true false null'),
            annotationPrefix: '@',
          }),
        ),
      ];
    case 'swift':
      return [
        getOrCreate('swift', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'actor any as async await break case catch class continue default defer do else enum extension fallthrough fileprivate final for func guard if import in init inout internal is let mutating nonisolated open operator override private protocol public repeat rethrows return self Self some static struct subscript super switch throw throws try typealias var where while',
            ),
            types: makeWordSet('Any Bool Character Double Float Int Int64 String UInt Void Array Dictionary Set Optional Result'),
            atoms: makeWordSet('true false nil'),
            annotationPrefix: '@',
          }),
        ),
      ];
    case 'php':
      return [
        getOrCreate('php', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'abstract and array as break callable case catch class clone const continue declare default do echo else elseif empty enddeclare endfor endforeach endif endswitch endwhile enum extends final finally fn for foreach function global goto if implements include include_once instanceof insteadof interface isset list match namespace new or print private protected public readonly require require_once return static switch throw trait try unset use var while xor yield',
            ),
            types: makeWordSet('int float string bool array object callable iterable void mixed never self parent static'),
            atoms: makeWordSet('true false null'),
            hashComment: true,
          }),
        ),
      ];
    case 'ruby':
      return [
        getOrCreate('ruby', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'alias and begin break case class def defined? do else elsif end ensure for if in module next not or redo rescue retry return self super then undef unless until when while yield require require_relative attr_accessor attr_reader attr_writer include extend',
            ),
            types: makeWordSet('String Integer Float Array Hash Symbol Object Module Class Proc Lambda'),
            atoms: makeWordSet('true false nil'),
            hashComment: true,
            slashComment: false,
          }),
        ),
      ];
    case 'lua':
      return [
        getOrCreate('lua', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'and break do else elseif end for function goto if in local not or repeat return then until while',
            ),
            types: makeWordSet('table string math io os coroutine debug package'),
            atoms: makeWordSet('true false nil'),
            slashComment: false,
            doubleDashComment: true,
          }),
        ),
      ];
    case 'graphql':
      return [
        getOrCreate('graphql', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'query mutation subscription fragment on type interface union enum input scalar extend directive schema implements repeatable',
            ),
            types: makeWordSet('Int Float String Boolean ID'),
            atoms: makeWordSet('true false null'),
            hashComment: true,
            slashComment: false,
            annotationPrefix: '@',
          }),
        ),
      ];
    case 'protobuf':
      return [
        getOrCreate('protobuf', () =>
          createClikeLanguage({
            keywords: makeWordSet(
              'syntax edition package import public weak option message enum service rpc returns stream oneof map reserved extensions extend group repeated optional required to max',
            ),
            types: makeWordSet(
              'double float int32 int64 uint32 uint64 sint32 sint64 fixed32 fixed64 sfixed32 sfixed64 bool string bytes',
            ),
            atoms: makeWordSet('true false'),
          }),
        ),
      ];
    case 'shell':
      return [shellLang];
    case 'dockerfile':
      return [dockerfileLang];
    case 'makefile':
      return [makefileLang];
    case 'toml':
    case 'ini':
      return [iniTomlLang];
    case 'diff':
      return [diffLang];
    case 'nginx':
      return [nginxLang];
    default:
      return [];
  }
}
