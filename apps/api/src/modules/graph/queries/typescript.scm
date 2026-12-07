; Imports, re-exports and the places where code uses a name, for TypeScript and TSX.
;
; This file only says where to look. What an import binds, which names are local to a
; function, and which uses are worth keeping is decided in extract.ts.

; --- imports -----------------------------------------------------------------------------
(import_statement) @import
(export_statement source: (string)) @reexport
(call_expression
  function: (identifier) @_function
  arguments: (arguments . (string) .)
  (#eq? @_function "require")) @require
(call_expression
  function: (import)
  arguments: (arguments . (string))) @dynamic_import

; --- uses --------------------------------------------------------------------------------
(call_expression function: [(identifier) (member_expression)] @reference.call)
(new_expression constructor: [(identifier) (member_expression)] @reference.instantiate)
(extends_clause value: [(identifier) (member_expression)] @reference.extends)
; Whether a type is implemented, extended or merely mentioned depends on where it stands.
(type_identifier) @reference.type

; --- names that are not worth looking up -------------------------------------------------
(type_parameter name: (type_identifier) @type_parameter)

(required_parameter pattern: (identifier) @local)
(optional_parameter pattern: (identifier) @local)
(arrow_function parameter: (identifier) @local)
(variable_declarator name: (identifier) @local)
(shorthand_property_identifier_pattern) @local
(pair_pattern value: (identifier) @local)
(array_pattern (identifier) @local)
(rest_pattern (identifier) @local)
(catch_clause parameter: (identifier) @local)
(for_in_statement left: (identifier) @local)

; The name of a declaration belongs to the scope around it, not to its own.
(function_declaration name: (identifier) @local.outer)
(generator_function_declaration name: (identifier) @local.outer)
