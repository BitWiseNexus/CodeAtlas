; Rendering a component uses it. Added to the queries of the grammars that know JSX
; (TSX and JavaScript). Lower-case names are HTML elements and are left out in extract.ts.

(jsx_opening_element name: [(identifier) (member_expression)] @reference.jsx)
(jsx_self_closing_element name: [(identifier) (member_expression)] @reference.jsx)
