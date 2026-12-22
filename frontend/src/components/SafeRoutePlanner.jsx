/**
 * Google Maps–style Safe Route planner:
 * full map → search destination → crime heatmap → ranked safer routes → start.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { contactsApi, mapsApi } from "../api/client";
import { useGeolocation } from "../hooks/useGeolocation";
import PlannerMap from "./PlannerMap";

export default function SafeRoutePlanner({
  token,
  onStartJourney,
  busy,
  startError = "",
}) {
  const [contacts, setContacts] = useState([]);
  const [contactId, setContactId] = useState("");
  const [query, setQuery] = useState("");
  const [suggestions, setSuggestions] = useState([]);
  const [searching, setSearching] = useState(false);
  const [originQuery, setOriginQuery] = useState("");
  const [originSuggestions, setOriginSuggestions] = useState([]);
  const [searchingOrigin, setSearchingOrigin] = useState(false);
  const [originOpen, setOriginOpen] = useState(false);
  const [destOpen, setDestOpen] = useState(false);
  const [topSearchOpen, setTopSearchOpen] = useState(false);
  const [activeField, setActiveField] = useState("dest"); // "origin" | "dest"
  const [routing, setRouting] = useState(false);
  const [origin, setOrigin] = useState(null);
  const [destination, setDestination] = useState(null);
  const [routes, setRoutes] = useState([]);
  const [selectedRouteId, setSelectedRouteId] = useState(null);
  const [heat, setHeat] = useState([]);
  const [showHeat, setShowHeat] = useState(true);
  const [panelOpen, setPanelOpen] = useState(true);
  const [crimeMeta, setCrimeMeta] = useState(null);
  const [error, setError] = useState("");
  const [status, setStatus] = useState("");
  const debounceRef = useRef(null);
  const originDebounceRef = useRef(null);
  const originUserEditedRef = useRef(false);
  const searchInputRef = useRef(null);
  const originInputRef = useRef(null);
  const destInputRef = useRef(null);

  const displayError = startError || error;

  const { position, error: geoError, requestOnce, permissionState, isLocating } =
    useGeolocation({ enabled: true });

  // Initial automatic location detection (never overrides manual user choice)
  useEffect(() => {
    if (position && !origin && !originUserEditedRef.current) {
      const initialLabel = position.label || "Current location";
      const initial = {
        lat: position.lat,
        lng: position.lng,
        label: initialLabel,
      };
      setOrigin(initial);
      setOriginQuery(initialLabel);

      // Asynchronously resolve address label for accurate visual feedback
      mapsApi
        .reverseGeocode(token, position.lat, position.lng)
        .then((res) => {
          if (res?.label && !originUserEditedRef.current) {
            setOrigin((prev) => (prev ? { ...prev, label: res.label } : prev));
            setOriginQuery(res.label);
          }
        })
        .catch(() => { });
    }
  }, [position, origin, token]);

  // Load contacts, crime heatmap, and police stations on boot
  useEffect(() => {
    async function boot() {
      try {
        const [c, crime] = await Promise.all([
          contactsApi.list(token),
          mapsApi.crimeHotspots(token),
        ]);
        const list = c.contacts || [];
        setContacts(list);
        const primary = list.find((x) => x.is_primary) || list[0];
        if (primary) setContactId(String(primary.id));
        setHeat(crime.heat || []);
        setCrimeMeta(crime.meta || null);
      } catch (err) {
        setError(err.message || "Failed to load planner.");
      }
    }
    boot();
  }, [token]);

  // Refresh police stations with distance relative to origin
  useEffect(() => {
    if (origin?.lat != null && origin?.lng != null) {
      mapsApi
        .policeStations(token, { lat: origin.lat, lng: origin.lng })
        .then((res) => {
          if (res?.police_stations) {
            setPoliceStations(res.police_stations);
          }
        })
        .catch(() => { });
    }
  }, [token, origin?.lat, origin?.lng]);


  const locateMe = useCallback(async () => {
    try {
      setStatus("Updating GPS location…");
      setError("");
      originUserEditedRef.current = false;
      setOriginOpen(false);
      setOriginSuggestions([]);
      const pos = await requestOnce();
      const updated = {
        lat: pos.lat,
        lng: pos.lng,
        label: pos.label || "Current location",
      };
      setOrigin(updated);
      setOriginQuery(updated.label);
      setStatus("Starting location set to current GPS.");

      try {
        const rev = await mapsApi.reverseGeocode(token, pos.lat, pos.lng);
        if (rev?.label && !originUserEditedRef.current) {
          updated.label = rev.label;
          setOrigin({ ...updated });
          setOriginQuery(rev.label);
        }
      } catch {
        /* ignore */
      }

      if (destination) {
        await computeRoutes(destination.lat, destination.lng, destination.label, updated);
      }
    } catch (err) {
      setError(err.message || "Could not get GPS location.");
    }
  }, [requestOnce, token, destination]);

  function onOriginSearchChange(e) {
    const value = e.target.value;
    originUserEditedRef.current = true;
    setOriginQuery(value);
    setOrigin(null);
    setOriginOpen(true);
    setActiveField("origin");
    setError("");
    if (originDebounceRef.current) clearTimeout(originDebounceRef.current);
    if (!value.trim()) {
      setOriginSuggestions([]);
      return;
    }
    originDebounceRef.current = setTimeout(async () => {
      setSearchingOrigin(true);
      try {
        const data = await mapsApi.geocode(token, value.trim());
        setOriginSuggestions(data.results || []);
      } catch (err) {
        setOriginSuggestions([]);
        setError(err.message || "Search failed.");
      } finally {
        setSearchingOrigin(false);
      }
    }, 250);
  }

  async function selectOriginSuggestion(item) {
    originUserEditedRef.current = true;
    const nextOrigin = { lat: item.lat, lng: item.lng, label: item.label };
    setOrigin(nextOrigin);
    setOriginQuery(item.label);
    setOriginSuggestions([]);
    setOriginOpen(false);
    setError("");
    if (destination) {
      await computeRoutes(destination.lat, destination.lng, destination.label, nextOrigin);
    } else {
      setStatus("Starting location set. Now choose a destination.");
      destInputRef.current?.focus();
    }
  }

  function clearOrigin() {
    originUserEditedRef.current = true;
    setOriginQuery("");
    setOrigin(null);
    setOriginSuggestions([]);
    setRoutes([]);
    setSelectedRouteId(null);
    setOriginOpen(true);
    setActiveField("origin");
    setStatus("");
    originInputRef.current?.focus();
  }

  async function handleSwap() {
    if (!origin && !destination) return;
    originUserEditedRef.current = true;
    const prevOrigin = origin;
    const prevDest = destination;
    const prevOriginQuery = originQuery;
    const prevQuery = query;

    setOrigin(prevDest);
    setOriginQuery(prevDest?.label || prevQuery || "");
    setDestination(prevOrigin);
    setQuery(prevOrigin?.label || prevOriginQuery || "");
    setOriginSuggestions([]);
    setSuggestions([]);
    setOriginOpen(false);
    setDestOpen(false);
    setTopSearchOpen(false);

    if (prevDest && prevOrigin) {
      await computeRoutes(prevOrigin.lat, prevOrigin.lng, prevOrigin.label, prevDest);
    } else {
      setRoutes([]);
      setSelectedRouteId(null);
    }
  }

  function onSearchChange(e, source = "top") {
    const value = e.target.value;
    setQuery(value);
    setDestination(null);
    setActiveField("dest");
    setError("");
    if (source === "panel") {
      setDestOpen(true);
    } else {
      setTopSearchOpen(true);
    }
    if (debounceRef.current) clearTimeout(debounceRef.current);
    if (!value.trim()) {
      setSuggestions([]);
      return;
    }
    debounceRef.current = setTimeout(async () => {
      setSearching(true);
      try {
        const data = await mapsApi.geocode(token, value.trim());
        setSuggestions(data.results || []);
      } catch (err) {
        setSuggestions([]);
        setError(err.message || "Search failed.");
      } finally {
        setSearching(false);
      }
    }, 250);
  }

  async function selectSuggestion(item) {
    const nextDest = { lat: item.lat, lng: item.lng, label: item.label };
    setQuery(item.label);
    setSuggestions([]);
    setDestOpen(false);
    setTopSearchOpen(false);
    setDestination(nextDest);
    setPanelOpen(true);
    setError("");
    if (origin) {
      await computeRoutes(item.lat, item.lng, item.label, origin);
    } else {
      setStatus("Destination set. Now choose a starting location (From) or tap GPS.");
      originInputRef.current?.focus();
    }
  }

  async function computeRoutes(destLat, destLng, destLabel, customOrigin = null) {
    setRouting(true);
    setError("");
    setStatus("Finding safest routes…");
    try {
      const start = customOrigin || origin;
      if (!start) {
        setRouting(false);
        setStatus("");
        setError("Choose a starting location (From) or tap GPS first.");
        return;
      }
      const data = await mapsApi.saferRoutes(token, {
        start_lat: start.lat,
        start_lng: start.lng,
        dest_lat: destLat,
        dest_lng: destLng,
      });
      setRoutes(data.routes || []);
      const recommended =
        data.routes?.find((r) => r.is_recommended) || data.routes?.[0];
      setSelectedRouteId(recommended ? recommended.id : null);
      setStatus(
        recommended
          ? `Safest path · Safety Score ${recommended.safety_score}`
          : "Routes ready."
      );
      if (destLabel) {
        setDestination((d) =>
          d || { lat: destLat, lng: destLng, label: destLabel }
        );
      }
    } catch (err) {
      setError(err.message || "Could not compute routes.");
      setRoutes([]);
    } finally {
      setRouting(false);
    }
  }

  // Allow clicking on map to choose either From or To (whichever is active)
  const handleMapClick = useCallback(
    async ({ lngLat }) => {
      if (!lngLat) return;
      const { lng, lat } = lngLat;
      const target = activeField === "origin" ? "origin" : "dest";
      setStatus(
        target === "origin"
          ? "Selected starting point on map…"
          : "Selected destination on map…"
      );

      let label = `${lat.toFixed(4)}, ${lng.toFixed(4)}`;
      try {
        const rev = await mapsApi.reverseGeocode(token, lat, lng);
        if (rev?.label) label = rev.label;
      } catch {
        /* ignore */
      }

      const picked = { lat, lng, label };
      setPanelOpen(true);
      setError("");

      if (target === "origin") {
        originUserEditedRef.current = true;
        setOrigin(picked);
        setOriginQuery(label);
        setOriginSuggestions([]);
        setOriginOpen(false);
        if (destination) {
          computeRoutes(destination.lat, destination.lng, destination.label, picked);
        } else {
          setStatus("Starting location set. Now pick a destination.");
          setActiveField("dest");
        }
      } else {
        setDestination(picked);
        setQuery(label);
        setSuggestions([]);
        setDestOpen(false);
        setTopSearchOpen(false);
        if (origin) {
          computeRoutes(lat, lng, label, origin);
        } else {
          setStatus("Destination set. Now pick a starting location (From) or tap GPS.");
          setActiveField("origin");
        }
      }
    },
    [activeField, origin, destination, token]
  );

  async function handleStart() {
    if (!origin) {
      setError("Search and select a starting location (From) or tap GPS.");
      setActiveField("origin");
      originInputRef.current?.focus();
      return;
    }
    if (!destination) {
      setError("Search and select a destination (To) first.");
      setActiveField("dest");
      destInputRef.current?.focus();
      return;
    }
    if (!contacts.length) {
      setError("Add an emergency contact first.");
      return;
    }
    const selected =
      routes.find((r) => r.id === selectedRouteId) || routes[0] || null;
    await onStartJourney({
      dest_label: destination.label || query || "Destination",
      dest_lat: destination.lat,
      dest_lng: destination.lng,
      start_lat: origin.lat,
      start_lng: origin.lng,
      active_contact_id: Number(contactId),
      expected_route: selected
        ? {
          safety_score: selected.safety_score,
          risk_indicator: selected.risk_indicator,
          coordinates: selected.coordinates,
          distance_m: selected.distance_m,
        }
        : null,
    });
  }

  function clearDestination() {
    setQuery("");
    setDestination(null);
    setRoutes([]);
    setSelectedRouteId(null);
    setSuggestions([]);
    setDestOpen(false);
    setTopSearchOpen(false);
    setActiveField("dest");
    setStatus("");
    (panelOpen ? destInputRef : searchInputRef).current?.focus();
  }

  async function handleOriginKeyDown(e) {
    if (e.key === "Enter") {
      e.preventDefault();
      if (originSuggestions.length > 0) {
        selectOriginSuggestion(originSuggestions[0]);
      } else if (originQuery.trim().length >= 2) {
        setSearchingOrigin(true);
        try {
          const data = await mapsApi.geocode(token, originQuery.trim());
          const list = data.results || [];
          if (list.length > 0) {
            selectOriginSuggestion(list[0]);
          } else {
            setError(`No places found for "${originQuery}". Try typing a landmark or area.`);
          }
        } catch (err) {
          setError(err.message || "Search failed.");
        } finally {
          setSearchingOrigin(false);
        }
      }
    }
  }

  async function handleKeyDown(e) {
    if (e.key === "Enter") {
      e.preventDefault();
      if (suggestions.length > 0) {
        selectSuggestion(suggestions[0]);
      } else if (query.trim().length >= 2) {
        setSearching(true);
        try {
          const data = await mapsApi.geocode(token, query.trim());
          const list = data.results || [];
          if (list.length > 0) {
            selectSuggestion(list[0]);
          } else {
            setError(`No places found for "${query}". Try typing a landmark or area.`);
          }
        } catch (err) {
          setError(err.message || "Search failed.");
        } finally {
          setSearching(false);
        }
      }
    }
  }

  const selectedRoute = routes.find((r) => r.id === selectedRouteId);

  return (
    <section className="journey-map-layout planner-layout">
      <div className="map-stage">
        <PlannerMap
          origin={origin}
          destination={destination}
          routes={routes}
          selectedRouteId={selectedRouteId}
          heat={heat}
          showHeat={showHeat}
          onSelectRoute={setSelectedRouteId}
          onMapClick={handleMapClick}
        />

        {/* Clean Google Maps–style floating search (synced with To) */}
        <div className="gmaps-topbar">
          <div className="gmaps-search-box">
            <span className="gmaps-search-icon" aria-hidden>
              ⌕
            </span>
            <input
              ref={searchInputRef}
              value={query}
              onChange={(e) => onSearchChange(e, "top")}
              onFocus={() => {
                setActiveField("dest");
                setTopSearchOpen(true);
                setOriginOpen(false);
                setDestOpen(false);
              }}
              onBlur={() => setTimeout(() => setTopSearchOpen(false), 180)}
              onKeyDown={handleKeyDown}
              placeholder="Search destination (To)"
              aria-label="Search destination"
              autoComplete="off"
            />
            {searching && topSearchOpen && <span className="gmaps-spinner" />}
            {query && !(searching && topSearchOpen) && (
              <button
                type="button"
                className="gmaps-clear"
                onClick={clearDestination}
                aria-label="Clear destination"
              >
                ×
              </button>
            )}
          </div>

          {topSearchOpen && searching && (
            <ul className="gmaps-suggest">
              <li style={{ padding: "0.75rem 1rem", color: "#64748b", fontSize: "0.88rem" }}>
                Searching places…
              </li>
            </ul>
          )}

          {topSearchOpen && !searching && query.trim().length >= 2 && suggestions.length > 0 && (
            <ul className="gmaps-suggest">
              {suggestions.map((s) => (
                <li key={`${s.lat}-${s.lng}-${s.label}`}>
                  <button
                    type="button"
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => selectSuggestion(s)}
                  >
                    <span className="gmaps-pin-mini" aria-hidden />
                    <span>{s.label}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}

          {topSearchOpen && !searching && query.trim().length >= 2 && suggestions.length === 0 && !destination && (
            <ul className="gmaps-suggest">
              <li style={{ padding: "0.75rem 1rem", color: "#94a3b8", fontSize: "0.85rem" }}>
                No places found for "{query}". Try typing college or landmark name.
              </li>
            </ul>
          )}
        </div>

        {/* Floating map controls */}
        <div className="gmaps-fabs">
          <button
            type="button"
            className={`gmaps-fab ${showHeat ? "active" : ""}`}
            onClick={() => setShowHeat((v) => !v)}
            title="Crime heatmap"
          >
            Heat
          </button>
          <button
            type="button"
            className="gmaps-fab"
            onClick={locateMe}
            disabled={isLocating}
            title="My location"
          >
            {isLocating ? "…" : "◎"}
          </button>
          <button
            type="button"
            className="gmaps-fab"
            onClick={() => setPanelOpen((v) => !v)}
            title="Directions panel"
          >
            {panelOpen ? "▾" : "▴"}
          </button>
        </div>

        {/* Directions / route panel */}
        {panelOpen && (
          <div className="gmaps-panel">
            <div className="gmaps-panel-inner">
              <div className="gmaps-brand-row">
                <strong>SafeRoute</strong>
                <span className="muted tiny">
                  Tap map to set {activeField === "origin" ? "From" : "To"}
                </span>
              </div>

              <div className="gmaps-legs-wrap">
                <div className="gmaps-legs">
                  {/* Editable FROM field */}
                  <div className="gmaps-leg-field">
                    <div
                      className={`gmaps-leg gmaps-leg-editable ${activeField === "origin" ? "is-active" : ""}`}
                      onClick={() => originInputRef.current?.focus()}
                    >
                      <span className="leg-dot origin" />
                      <div className="leg-text">
                        <span className="leg-label">From</span>
                        <input
                          ref={originInputRef}
                          className="leg-input"
                          value={originQuery}
                          onChange={onOriginSearchChange}
                          onFocus={() => {
                            setActiveField("origin");
                            setOriginOpen(true);
                            setDestOpen(false);
                            setTopSearchOpen(false);
                          }}
                          onBlur={() => setTimeout(() => setOriginOpen(false), 180)}
                          onKeyDown={handleOriginKeyDown}
                          placeholder="Choose starting location"
                          aria-label="Starting location"
                          autoComplete="off"
                        />
                      </div>
                      {searchingOrigin && <span className="gmaps-spinner gmaps-spinner-sm" />}
                      {originQuery && !searchingOrigin && (
                        <button
                          type="button"
                          className="leg-clear-btn"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => {
                            e.stopPropagation();
                            clearOrigin();
                          }}
                          aria-label="Clear starting location"
                          title="Clear starting location"
                        >
                          ×
                        </button>
                      )}
                      <button
                        type="button"
                        className="link-btn"
                        onMouseDown={(e) => e.preventDefault()}
                        onClick={(e) => {
                          e.stopPropagation();
                          locateMe();
                        }}
                        disabled={isLocating}
                        title="Use current GPS location"
                      >
                        {isLocating ? "…" : "GPS"}
                      </button>
                    </div>

                    {originOpen && (
                      <ul className="gmaps-suggest leg-suggest">
                        <li>
                          <button
                            type="button"
                            className="leg-gps-option"
                            onMouseDown={(e) => e.preventDefault()}
                            onClick={() => locateMe()}
                          >
                            <span className="leg-gps-icon" aria-hidden>◎</span>
                            <span>Use current GPS location</span>
                          </button>
                        </li>
                        {searchingOrigin && (
                          <li className="leg-suggest-note">Searching places…</li>
                        )}
                        {!searchingOrigin &&
                          originSuggestions.map((s) => (
                            <li key={`orig-${s.lat}-${s.lng}-${s.label}`}>
                              <button
                                type="button"
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => selectOriginSuggestion(s)}
                              >
                                <span className="gmaps-pin-mini origin" aria-hidden />
                                <span>{s.label}</span>
                              </button>
                            </li>
                          ))}
                        {!searchingOrigin &&
                          originQuery.trim().length >= 2 &&
                          originSuggestions.length === 0 &&
                          !origin && (
                            <li className="leg-suggest-note">
                              No places found for "{originQuery}".
                            </li>
                          )}
                      </ul>
                    )}
                  </div>

                  <div className="gmaps-leg-line" />

                  {/* Editable TO field */}
                  <div className="gmaps-leg-field">
                    <div
                      className={`gmaps-leg gmaps-leg-editable ${activeField === "dest" ? "is-active" : ""}`}
                      onClick={() => destInputRef.current?.focus()}
                    >
                      <span className="leg-dot dest" />
                      <div className="leg-text">
                        <span className="leg-label">To</span>
                        <input
                          ref={destInputRef}
                          className="leg-input"
                          value={query}
                          onChange={(e) => onSearchChange(e, "panel")}
                          onFocus={() => {
                            setActiveField("dest");
                            setDestOpen(true);
                            setOriginOpen(false);
                            setTopSearchOpen(false);
                          }}
                          onBlur={() => setTimeout(() => setDestOpen(false), 180)}
                          onKeyDown={handleKeyDown}
                          placeholder="Choose destination"
                          aria-label="Destination"
                          autoComplete="off"
                        />
                      </div>
                      {searching && destOpen && <span className="gmaps-spinner gmaps-spinner-sm" />}
                      {(query || destination) && !(searching && destOpen) && (
                        <button
                          type="button"
                          className="leg-clear-btn"
                          onMouseDown={(e) => e.preventDefault()}
                          onClick={(e) => {
                            e.stopPropagation();
                            clearDestination();
                          }}
                          aria-label="Clear destination"
                          title="Clear destination"
                        >
                          ×
                        </button>
                      )}
                    </div>

                    {destOpen && (searching || suggestions.length > 0 || (query.trim().length >= 2 && !destination)) && (
                      <ul className="gmaps-suggest leg-suggest">
                        {searching && (
                          <li className="leg-suggest-note">Searching places…</li>
                        )}
                        {!searching &&
                          suggestions.map((s) => (
                            <li key={`dest-${s.lat}-${s.lng}-${s.label}`}>
                              <button
                                type="button"
                                onMouseDown={(e) => e.preventDefault()}
                                onClick={() => selectSuggestion(s)}
                              >
                                <span className="gmaps-pin-mini" aria-hidden />
                                <span>{s.label}</span>
                              </button>
                            </li>
                          ))}
                        {!searching &&
                          query.trim().length >= 2 &&
                          suggestions.length === 0 &&
                          !destination && (
                            <li className="leg-suggest-note">
                              No places found for "{query}".
                            </li>
                          )}
                      </ul>
                    )}
                  </div>
                </div>

                <button
                  type="button"
                  className="gmaps-swap-btn"
                  onClick={handleSwap}
                  disabled={!origin && !destination}
                  title="Swap From and To"
                  aria-label="Swap starting location and destination"
                >
                  ⇅
                </button>
              </div>

              {contacts.length === 0 ? (
                <div className="alert alert-error">
                  Add a trusted contact first.{" "}
                  <Link to="/contacts">Contacts</Link>
                </div>
              ) : (
                <label className="planner-contact">
                  Alert contact
                  <select
                    value={contactId}
                    onChange={(e) => setContactId(e.target.value)}
                  >
                    {contacts.map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                        {c.is_primary ? " (Primary)" : ""}
                      </option>
                    ))}
                  </select>
                </label>
              )}

              <div className="planner-toggles">
                <label className="heat-toggle">
                  <input
                    type="checkbox"
                    checked={showHeat}
                    onChange={(e) => setShowHeat(e.target.checked)}
                  />
                  Crime heatmap
                </label>
                <span className="muted tiny">
                  GPS: {permissionState === "approximate" ? "Network" : permissionState}
                </span>
              </div>
              {crimeMeta?.source && (
                <p className="muted tiny heat-source">
                  Heatmap: {crimeMeta.title || "Crime dataset"}
                  {crimeMeta.hotspot_count
                    ? ` · ${crimeMeta.hotspot_count} spots`
                    : ""}
                </p>
              )}

              {displayError && <div className="map-error">{displayError}</div>}
              {geoError && <div className="map-error">{geoError}</div>}
              {status && <div className="map-ok">{status}</div>}
              {routing && (
                <div className="muted tiny">Computing safest paths…</div>
              )}

              {routes.length > 0 && (
                <div className="route-cards">
                  <div className="route-cards-title">
                    {routes.length} route{routes.length === 1 ? "" : "s"} · pick safest
                  </div>
                  {routes.map((r) => (
                    <button
                      key={r.id}
                      type="button"
                      className={`route-card ${r.id === selectedRouteId ? "selected" : ""} ${r.is_recommended ? "recommended" : ""}`}
                      onClick={() => setSelectedRouteId(r.id)}
                    >
                      <div className="route-card-top">
                        <strong>
                          {r.is_recommended ? "Safest · " : ""}
                          {r.label}
                        </strong>
                        <span
                          className={`score score-${riskClass(r.safety_score)}`}
                        >
                          {r.safety_score}
                        </span>
                      </div>
                      <div className="route-card-meta">
                        {formatDistance(r.distance_m)}
                        {r.duration_sec != null
                          ? ` · ${Math.round(r.duration_sec / 60)} min`
                          : ""}
                        {" · "}
                        {r.risk_indicator?.replaceAll("_", " ")}
                      </div>
                    </button>
                  ))}
                </div>
              )}

              <button
                type="button"
                className="btn btn-start"
                disabled={busy || routing || !origin || !destination || !contacts.length}
                onClick={handleStart}
              >
                {busy
                  ? "Starting…"
                  : selectedRoute
                    ? `START JOURNEY · Score ${selectedRoute.safety_score}`
                    : "START JOURNEY"}
              </button>

              <p className="planner-disclaimer">
                {crimeMeta?.disclaimer ||
                  "Demo crime data + Safety Score are historical risk indicators only — not a guarantee of safety."}
              </p>
            </div>
          </div>
        )}
      </div>
    </section>
  );
}

function formatDistance(m) {
  if (m == null) return "—";
  return m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m)} m`;
}

function riskClass(score) {
  if (score >= 75) return "good";
  if (score >= 50) return "mid";
  return "low";
}
