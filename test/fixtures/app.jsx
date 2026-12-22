import { Component, createContext, forwardRef, memo, useContext, useEffect, useMemo, useRef, useState } from "react";
import { createRoot } from "react-dom/client";

const ThemeContext = createContext("light");
ThemeContext.displayName = "Theme";

const StableRow = memo(function Row({ label }) {
  return <li>{label}</li>;
});

const UnstableRow = memo(function ActionRow({ label, onSelect, options }) {
  return <li onClick={onSelect} data-size={options.size}>{label}</li>;
});

const FancyInput = forwardRef(function FancyInput(props, ref) {
  return <input ref={ref} {...props} />;
});

function Static() {
  return <p>static</p>;
}

function ThemeLabel() {
  return <span id="theme">{useContext(ThemeContext)}</span>;
}

const ThemeGate = memo(function ThemeGate() {
  return <ThemeLabel />;
});

class Legacy extends Component {
  state = { clicks: 0 };

  render() {
    return (
      <button id="legacy" onClick={() => this.setState({ clicks: this.state.clicks + 1 })}>
        Legacy {this.state.clicks}
      </button>
    );
  }
}

function Silent() {
  return null;
}

function Modal() {
  return <div role="dialog">Modal</div>;
}

function Item({ id }) {
  return <li data-item={id}>Item {id}</li>;
}

function ItemList() {
  const [ids, setIds] = useState([1, 2, 3, 4, 5, 6]);
  return (
    <section>
      <button id="drop-first" onClick={() => setIds((current) => current.slice(1))}>Drop first</button>
      <ul>{ids.map((id) => <Item key={id} id={id} />)}</ul>
    </section>
  );
}

function SearchBox() {
  const [query, setQuery] = useState("initial");
  return (
    <label>
      Search
      <FancyInput value={query} onChange={(event) => setQuery(event.target.value)} />
      <output id="echo">{JSON.stringify(query)}</output>
    </label>
  );
}

const shared = { unit: "px" };

function DataProbe({ data }) {
  const element = useRef(null);
  const total = useMemo(() => data.long.length, [data]);
  useEffect(() => {
    element.current.dataset.ready = "true";
  }, [total]);
  return <div id="probe" ref={element}>{total}</div>;
}

function createProbeData() {
  const circular = { name: "loop" };
  circular.self = circular;
  return {
    left: shared,
    right: shared,
    circular,
    map: new Map([["a", 1]]),
    set: new Set(["x"]),
    date: new Date("2026-01-02T03:04:05.000Z"),
    long: Array.from({ length: 25 }, (_, index) => index),
    element: <Static />,
    notANumber: Number.NaN,
    text: "y".repeat(2100),
  };
}

const probeData = createProbeData();

function App() {
  const [count, setCount] = useState(0);
  const [open, setOpen] = useState(false);
  const [theme, setTheme] = useState("light");
  const [late, setLate] = useState(false);

  return (
    <ThemeContext.Provider value={theme}>
      <button id="count" onClick={() => setCount((value) => value + 1)}>Count {count}</button>
      <button id="toggle" onClick={() => setOpen((value) => !value)}>Toggle modal</button>
      <button id="switch-theme" onClick={() => setTheme("dark")}>Dark</button>
      <button id="show-late" onClick={() => setTimeout(() => setLate(true), 300)}>Show late</button>
      <button id="log-error" onClick={() => console.error("fixture failure")}>Log error</button>
      <button id="throw-error" onClick={() => { throw new Error("fixture crash"); }}>Throw</button>
      <ul>
        <StableRow label="stable" />
        <UnstableRow label="unstable" onSelect={() => {}} options={{ size: "m" }} />
      </ul>
      <Static />
      <ThemeGate />
      <Legacy />
      <Silent />
      <DataProbe data={probeData} />
      <SearchBox />
      <ItemList />
      {open ? <Modal /> : null}
      {late ? <Modal key="late" /> : null}
    </ThemeContext.Provider>
  );
}

createRoot(document.getElementById("root")).render(<App />);
