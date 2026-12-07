; Definitions, calls and import bindings for JavaScript and JSX.
; Same conventions as typescript.scm.

; --- functions ---------------------------------------------------------------------------
(function_declaration name: (identifier) @name) @definition.function
(generator_function_declaration name: (identifier) @name) @definition.function
(variable_declarator
  name: (identifier) @name
  value: [(arrow_function) (function_expression) (generator_function)]) @definition.function
(export_statement
  value: [(arrow_function) (function_expression) (generator_function)]) @definition.function

; CommonJS: `exports.name = function () {}` and `module.exports.name = () => {}`.
(assignment_expression
  left: (member_expression
    object: (identifier) @_object
    property: (property_identifier) @name)
  right: [(arrow_function) (function_expression) (generator_function)]
  (#eq? @_object "exports")) @definition.function
(assignment_expression
  left: (member_expression
    object: (member_expression
      object: (identifier) @_object
      property: (property_identifier) @_property)
    property: (property_identifier) @name)
  right: [(arrow_function) (function_expression) (generator_function)]
  (#eq? @_object "module")
  (#eq? @_property "exports")) @definition.function

; --- classes -----------------------------------------------------------------------------
(class_declaration name: (identifier) @name) @definition.class
(export_statement value: (class)) @definition.class

; --- class members -----------------------------------------------------------------------
(method_definition
  name: [(property_identifier) (private_property_identifier)] @name) @definition.method
(field_definition
  property: [(property_identifier) (private_property_identifier)] @name
  value: [(arrow_function) (function_expression)]) @definition.method

; --- variables (kept only when exported; see extract.ts) ---------------------------------
(lexical_declaration (variable_declarator name: (identifier) @name) @definition.variable)
(variable_declaration (variable_declarator name: (identifier) @name) @definition.variable)

; --- what a piece of code uses -----------------------------------------------------------
(call_expression function: [(identifier) (member_expression)] @callee)
(new_expression constructor: [(identifier) (member_expression)] @callee)

(import_clause (identifier) @import.name)
(namespace_import (identifier) @import.name)
(import_specifier !alias name: (identifier) @import.name)
(import_specifier alias: (identifier) @import.name)
