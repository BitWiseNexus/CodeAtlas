; Imports, re-exports and the places where code uses a name, for JavaScript.
; Same conventions as typescript.scm.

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
(class_heritage [(identifier) (member_expression)] @reference.extends)

; --- names that are not worth looking up -------------------------------------------------
(formal_parameters (identifier) @local)
(formal_parameters (assignment_pattern left: (identifier) @local))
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
