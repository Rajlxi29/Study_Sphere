import React, { useState, useEffect, useCallback } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import { ArrowLeft, ChevronLeft, ChevronRight, RotateCw, Shuffle, Layers, CheckCircle2 } from 'lucide-react';
import Navbar from '../components/Navbar';
import Footer from '../components/Footer';
import API from '../api/axios';
import './FlashcardsPage.css';

export default function FlashcardsPage() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [deck, setDeck] = useState({ title: 'Flashcards', cards: [] });
  const [cards, setCards] = useState([]);
  const [index, setIndex] = useState(0);
  const [flipped, setFlipped] = useState(false);
  const [mastered, setMastered] = useState(new Set());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');

  useEffect(() => {
    let active = true;
    const fetchFlashcards = async () => {
      setLoading(true);
      setError('');
      try {
        const res = await API.get(`/roadmaps/${encodeURIComponent(id)}/flashcards`);
        if (active && res.data) {
          setDeck(res.data);
          setCards(res.data.cards || []);
          setIndex(0);
          setFlipped(false);
        }
      } catch (err) {
        if (active) {
          setError(err.response?.data?.message || 'Unable to load flashcards.');
        }
      } finally {
        if (active) setLoading(false);
      }
    };
    fetchFlashcards();
    return () => { active = false; };
  }, [id]);

  const handleNext = useCallback(() => {
    if (cards.length === 0) return;
    setFlipped(false);
    setIndex(i => (i + 1) % cards.length);
  }, [cards.length]);

  const handlePrev = useCallback(() => {
    if (cards.length === 0) return;
    setFlipped(false);
    setIndex(i => (i - 1 + cards.length) % cards.length);
  }, [cards.length]);

  const handleShuffle = () => {
    const copy = [...cards];
    for (let i = copy.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [copy[i], copy[j]] = [copy[j], copy[i]];
    }
    setCards(copy);
    setIndex(0);
    setFlipped(false);
  };

  const toggleMastered = (cardId) => {
    setMastered(prev => {
      const next = new Set(prev);
      if (next.has(cardId)) next.delete(cardId);
      else next.add(cardId);
      return next;
    });
  };

  useEffect(() => {
    const onKeyDown = (e) => {
      if (e.code === 'Space') {
        e.preventDefault();
        setFlipped(f => !f);
      } else if (e.code === 'ArrowRight') {
        handleNext();
      } else if (e.code === 'ArrowLeft') {
        handlePrev();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [handleNext, handlePrev]);

  const currentCard = cards[index];
  const masteredPct = cards.length > 0 ? Math.round((mastered.size / cards.length) * 100) : 0;

  return (
    <div className="page-layout">
      <Navbar />
      <main className="flashcards-page animate-in">
        <div className="container container-sm">
          <div className="fc-header">
            <button className="rm-back" onClick={() => navigate(-1)}>
              <ArrowLeft size={15} /> Back to roadmap
            </button>
            <div className="fc-title-row">
              <div>
                <div className="fc-eyebrow"><Layers size={12} /> Spaced Repetition Deck</div>
                <h1 className="fc-title font-display">{deck.title}</h1>
              </div>
              {cards.length > 0 && (
                <button className="btn btn-secondary btn-sm" onClick={handleShuffle}>
                  <Shuffle size={14} /> Shuffle
                </button>
              )}
            </div>
          </div>

          {loading ? (
            <div className="fc-empty card">Loading flashcards...</div>
          ) : error ? (
            <div className="fc-empty card">{error}</div>
          ) : cards.length === 0 ? (
            <div className="fc-empty card">
              No flashcards were generated for this roadmap yet.
            </div>
          ) : (
            <>
              <div className="fc-progress-row">
                <span>Card {index + 1} of {cards.length}</span>
                <div className="progress-track" style={{ flex: 1 }}>
                  <div className="progress-fill" style={{ width: `${masteredPct}%` }} />
                </div>
                <span>{mastered.size}/{cards.length} mastered</span>
              </div>

              <div
                className={`fc-card card ${flipped ? 'flipped' : ''}`}
                onClick={() => setFlipped(f => !f)}
                role="button"
                tabIndex={0}
              >
                <div className="fc-card-badge">
                  {flipped ? 'ANSWER' : 'QUESTION / TERM'}
                </div>
                <div className="fc-card-content font-display">
                  {flipped ? currentCard.back : currentCard.front}
                </div>
                <div className="fc-card-hint">
                  <RotateCw size={13} /> Click or press Space to flip
                </div>
              </div>

              <div className="fc-controls">
                <button className="btn btn-secondary" onClick={handlePrev}>
                  <ChevronLeft size={16} /> Previous
                </button>
                <button
                  className={`btn ${mastered.has(currentCard.id) ? 'btn-primary' : 'btn-ghost'}`}
                  onClick={() => toggleMastered(currentCard.id)}
                >
                  <CheckCircle2 size={15} />
                  {mastered.has(currentCard.id) ? 'Mastered' : 'Mark mastered'}
                </button>
                <button className="btn btn-primary" onClick={handleNext}>
                  Next <ChevronRight size={16} />
                </button>
              </div>
            </>
          )}
        </div>
      </main>
      <Footer />
    </div>
  );
}
