// Applies on Enter or after a pause. Remount (change `key`) to clear it.
import React, { useEffect, useState } from 'react';
import { field } from './ui';

const SearchBox = ({ onSearch, placeholder }) => {
  const [text, setText] = useState('');
  const apply = () => onSearch(text.trim().toLowerCase());
  useEffect(() => {
    const t = setTimeout(apply, 400);
    return () => clearTimeout(t);
  }, [text]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <input
      aria-label="Search staff"
      className={`${field} !h-9 !w-72 max-w-full`}
      placeholder={placeholder}
      value={text}
      onChange={(e) => setText(e.target.value)}
      onKeyDown={(e) => e.key === 'Enter' && apply()}
    />
  );
};

export default SearchBox;
